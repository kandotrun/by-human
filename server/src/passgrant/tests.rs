use super::*;

const ORIGIN: &str = "http://localhost:4310";
const SCOPE: &str = "mcp_notes_preview";

struct Fixture {
    gate: Arc<Gate>,
    key: pg::AgentKeyPair,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.gate.directory).unwrap();
    }
}

impl Fixture {
    fn open(directory: PathBuf, origin: &str) -> Result<Arc<Gate>> {
        Gate::open(
            Policy {
                directory,
                origin: origin.into(),
            },
            &BrowserOrigins::loopback("127.0.0.1:4310".parse().unwrap()),
            vec![McpToolInfo {
                server: "notes".into(),
                remote_name: "preview".into(),
                name: SCOPE.into(),
                description: String::new(),
            }],
        )
    }

    fn new() -> Self {
        let directory = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&directory).unwrap();
        let key = pg::AgentKeyPair::generate(pg::AgentKeyAlgorithm::ES256).unwrap();
        let credential = pg::StoredCredential {
            credential_id: "test".into(),
            subject: OWNER.into(),
            rp_id: "localhost".into(),
            alg: pg::CoseAlgorithm::Es256,
            public_key_jwk: key.public_jwk().clone(),
            sign_count: 0,
            label: None,
            created_at: now(),
            last_used_at: None,
        };
        fs::write(
            directory.join("owner.json"),
            serde_json::to_vec(&(ORIGIN, credential)).unwrap(),
        )
        .unwrap();
        Self {
            gate: Self::open(directory, ORIGIN).unwrap(),
            key,
        }
    }

    async fn propose(&self, step: bool) -> String {
        let scopes = vec![SCOPE.to_string()];
        let (scopes, step_up) = if step {
            (vec![], scopes)
        } else {
            (scopes, vec![])
        };
        self.gate
            .command(Command::Propose {
                scopes,
                step_up,
                minutes: 1,
            })
            .await
            .unwrap()["challenge"]
            .as_str()
            .unwrap()
            .into()
    }

    fn sign(&self, challenge: &str) -> pg::WebAuthnAssertionPayload {
        pg::sign_webauthn_assertion(
            &self.key,
            "test",
            "localhost",
            ORIGIN,
            challenge,
            5,
            0,
            true,
        )
        .unwrap()
    }

    async fn grant(&self, step: bool) {
        let assertion = self.sign(&self.propose(step).await);
        self.gate
            .command(Command::Grant { assertion })
            .await
            .unwrap();
    }
}

fn call() -> ToolCall {
    ToolCall {
        call_id: "example".into(),
        name: SCOPE.into(),
        arguments: json!({"number":9007199254740993_u64,"text":"春の予定 🌸"}),
        namespace: None,
    }
}

#[tokio::test]
async fn only_pinned_owner_with_uv_and_exact_origin_can_delegate() {
    let f = Fixture::new();
    assert!(
        crate::mcp::config::McpConfig::from_json(br#"{"servers":[],"passgrant":null}"#).is_err()
    );
    for bad in [
        "http://localhost:4321",
        "http://127.0.0.1:4310",
        "https://other.example",
    ] {
        assert!(Fixture::open(f.gate.directory.clone(), bad).is_err());
    }
    assert!(
        f.gate
            .command(Command::Register {
                code: "a".repeat(64)
            })
            .await
            .is_err()
    );
    assert!(
        f.gate
            .command(Command::Propose {
                scopes: vec!["unknown".into()],
                step_up: vec![],
                minutes: 1
            })
            .await
            .is_err()
    );
    for (rp, origin, flags) in [
        ("localhost", ORIGIN, 1),
        ("localhost", ORIGIN, 4),
        ("localhost", "http://localhost:4321", 5),
        ("example.org", ORIGIN, 5),
    ] {
        let challenge = f.propose(false).await;
        let assertion =
            pg::sign_webauthn_assertion(&f.key, "test", rp, origin, &challenge, flags, 0, true)
                .unwrap();
        assert!(f.gate.command(Command::Grant { assertion }).await.is_err());
    }
    let stale = f.sign(&f.propose(false).await);
    f.propose(true).await;
    assert!(
        f.gate
            .command(Command::Grant { assertion: stale })
            .await
            .is_err()
    );
    assert!(f.gate.check(Uuid::new_v4(), &call()).await.is_err());
}

#[tokio::test]
async fn direct_grant_is_bounded_revocable_and_process_local() {
    let f = Fixture::new();
    f.grant(false).await;
    let run = Uuid::new_v4();
    assert!(f.gate.check(run, &call()).await.is_ok());
    assert!(
        f.gate
            .check(
                run,
                &ToolCall {
                    name: "mcp_other_preview".into(),
                    ..call()
                }
            )
            .await
            .is_err()
    );
    let restarted = Fixture::open(f.gate.directory.clone(), ORIGIN).unwrap();
    assert!(restarted.check(run, &call()).await.is_err());
    f.gate.command(Command::Revoke).await.unwrap();
    assert!(f.gate.check(run, &call()).await.is_err());

    f.propose(false).await;
    let mut s = f.gate.state.lock().await;
    let payload = s.proposal.as_mut().unwrap();
    payload.issued_at = now() - 61;
    payload.expires_at = now() - 1;
    let digest = pg::compute_mandate_digest(&pg::MandatePayload::Root(payload.clone())).unwrap();
    drop(s);
    assert!(
        f.gate
            .command(Command::Grant {
                assertion: f.sign(&digest)
            })
            .await
            .is_err()
    );
}

#[tokio::test]
async fn approval_covers_exact_body_and_only_one_decision_wins() {
    let f = Fixture::new();
    f.grant(true).await;
    let run = Uuid::new_v4();
    let call = call();
    let mut check = Box::pin(f.gate.check(run, &call));
    assert!(futures_util::poll!(&mut check).is_pending());
    let s = f.gate.state.lock().await;
    let p = s.pending.as_ref().unwrap();
    let args: Value = serde_json::from_str(p.display["arguments"].as_str().unwrap()).unwrap();
    assert_eq!(args, call.arguments);
    let body = json!({"run":run,"server":p.display["server"],"tool":p.display["tool"],"call":{
        "name":SCOPE,"call_id":"example","arguments":args
    }});
    let digest = |body: &Value| {
        pg::compute_action_digest(&pg::ActionDigestInput {
            rp_id: "localhost".into(),
            method: "POST".into(),
            path: PATH.into(),
            body_hash: pg::compute_body_hash(Some(&serde_json::to_vec(body).unwrap())),
            summary: p.record.summary.clone(),
            agent_jkt: f.gate.agent.jkt().into(),
            root_mandate_id: p.record.root_mandate_id.clone(),
            idempotency_key: p.record.idempotency_key.clone(),
        })
        .unwrap()
    };
    assert_eq!(digest(&body), p.display["challenge"]);
    for field in [
        "/run",
        "/server",
        "/tool",
        "/call/call_id",
        "/call/arguments/number",
        "/call/arguments/text",
    ] {
        let mut changed = body.clone();
        *changed.pointer_mut(field).unwrap() = json!("changed");
        assert_ne!(digest(&changed), p.display["challenge"]);
    }
    let assertion = f.sign(&digest(&body));
    let id = p.record.approval_id.clone();
    drop(s);
    let decide = || Command::Decide {
        id: id.clone(),
        assertion: assertion.clone(),
        approve: true,
    };
    let (first, second) = tokio::join!(f.gate.command(decide()), f.gate.command(decide()));
    assert_ne!(first.is_ok(), second.is_ok());
    assert!(check.await.is_ok());
    assert!(f.gate.command(decide()).await.is_err());
    let mut next = Box::pin(f.gate.check(Uuid::new_v4(), &call));
    assert!(futures_util::poll!(&mut next).is_pending());
    let new_id = f
        .gate
        .state
        .lock()
        .await
        .pending
        .as_ref()
        .unwrap()
        .record
        .approval_id
        .clone();
    assert!(
        f.gate
            .command(Command::Decide {
                id: new_id,
                assertion,
                approve: true
            })
            .await
            .is_err()
    );
    assert!(next.await.is_err());
}

#[tokio::test]
async fn expired_or_abandoned_wait_cannot_be_decided() {
    let f = Fixture::new();
    f.grant(true).await;
    for expire in [true, false] {
        let call = call();
        let mut check = Box::pin(f.gate.check(Uuid::new_v4(), &call));
        assert!(futures_util::poll!(&mut check).is_pending());
        let mut s = f.gate.state.lock().await;
        let p = s.pending.as_mut().unwrap();
        let command = Command::Decide {
            id: p.record.approval_id.clone(),
            assertion: f.sign(&p.record.action_digest),
            approve: true,
        };
        if expire {
            p.record.expires_at = now();
        } else {
            drop(check);
        }
        drop(s);
        assert!(f.gate.command(command).await.is_err());
    }
}

#[tokio::test]
async fn initial_publication_is_atomic_and_never_replaces_the_owner() {
    let f = Fixture::new();
    let owner = f.gate.directory.join("owner.json");
    let saved = fs::read(&owner).unwrap();
    let mut credential = f
        .gate
        .state
        .lock()
        .await
        .credentials
        .get_credential("test")
        .unwrap();
    credential.credential_id = "other".into();
    assert!(f.gate.publish_owner(&credential, true).is_err());
    assert_eq!(fs::read(owner).unwrap(), saved);
    assert_eq!(fs::read_dir(&f.gate.directory).unwrap().count(), 1);
}
