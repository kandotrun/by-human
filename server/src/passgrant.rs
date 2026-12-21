//! A process-local agent and one owner. Only the registered public credential
//! survives a restart. No grant, proof or signing key crosses the MCP transport.
use anyhow::{Context, Result, ensure};
use chrono::Utc;
use passgrant_core::{self as pg, CredentialStore, MemoryStore};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs, io::Write, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::{Mutex, oneshot};
use tokio_util::sync::CancellationToken;
use webauthn_rs::prelude::*;

use crate::{
    browser_session::BrowserOrigins,
    engine::{EngineError, EngineErrorKind, ToolCall},
    mcp::McpToolInfo,
};

const OWNER: &str = "owner";
const PATH: &str = "/mcp/tools/call";
const DENIED: EngineError = EngineError::new(EngineErrorKind::Permission, "MCP permission denied");
fn now() -> i64 {
    Utc::now().timestamp()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    origin: String,
    directory: PathBuf,
}

pub struct Gate {
    pub(crate) origin: String,
    rp: String,
    directory: PathBuf,
    webauthn: Webauthn,
    tools: Vec<McpToolInfo>,
    agent: pg::AgentKeyPair,
    state: Mutex<State>,
}

struct Registration {
    state: PasskeyRegistration,
    deadline: i64,
    code_hash: String,
    challenge: String,
}

struct Proposal {
    payload: pg::RootMandatePayload,
    challenge: String,
}

#[derive(Default)]
struct State {
    credentials: MemoryStore,
    credential_id: Option<String>,
    registration: Option<Registration>,
    proposal: Option<Proposal>,
    mandate: Option<pg::MandateEnvelope>,
    pending: Option<Pending>,
    replay: MemoryStore,
}

struct Pending {
    record: pg::ApprovalRecord,
    approvals: MemoryStore,
    display: Value,
    resume: oneshot::Sender<(MemoryStore, String)>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Command {
    Status,
    Register {
        code: String,
    },
    Save {
        code: String,
        challenge: String,
        credential: Box<RegisterPublicKeyCredential>,
    },
    Propose {
        scopes: Vec<String>,
        step_up: Vec<String>,
        minutes: i64,
    },
    Grant {
        challenge: String,
        assertion: pg::WebAuthnAssertionPayload,
    },
    Revoke {
        mandate_id: String,
    },
    Decide {
        approve: bool,
        id: String,
        assertion: pg::WebAuthnAssertionPayload,
    },
}

impl Gate {
    pub fn open(
        policy: Policy,
        origins: &BrowserOrigins,
        tools: Vec<McpToolInfo>,
    ) -> Result<Arc<Self>> {
        let Policy { origin, directory } = policy;
        let url = Url::parse(&origin)?;
        let rp = url.domain().context("domain required")?.to_owned();
        ensure!(
            url.origin().ascii_serialization() == origin
                && origins.contains(&origin)
                && (url.scheme() == "https" || rp == "localhost")
        );
        ensure!(!tools.is_empty() && directory.is_absolute() && directory.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            ensure!(fs::metadata(&directory)?.permissions().mode() & 0o077 == 0);
        }
        let mut state = State::default();
        let file = directory.join("owner.json");
        if file.try_exists()? {
            let (saved_origin, credential): (String, pg::StoredCredential) =
                serde_json::from_slice(&fs::read(file)?)?;
            ensure!(
                saved_origin == origin && credential.rp_id == rp && credential.subject == OWNER
            );
            state.credential_id = Some(credential.credential_id.clone());
            state.credentials.save_credential(credential);
        } else {
            registration_code(&directory)?;
        }
        Ok(Arc::new(Self {
            webauthn: WebauthnBuilder::new(&rp, &url)?
                .rp_name("by-human")
                .build()?,
            rp,
            origin,
            tools,
            directory,
            agent: pg::AgentKeyPair::generate(pg::AgentKeyAlgorithm::Ed25519)?,
            state: Mutex::new(state),
        }))
    }

    fn save_counter(&self, state: &State) -> Result<()> {
        let credential = state
            .credentials
            .get_credential(state.credential_id.as_deref().context("owner")?)
            .context("owner")?;
        self.publish_owner(&credential, false)
    }

    fn publish_owner(&self, credential: &pg::StoredCredential, initial: bool) -> Result<()> {
        let bytes = serde_json::to_vec(&(&self.origin, credential))?;
        let tmp = self.directory.join(format!("{}.tmp", Uuid::new_v4()));
        let owner = self.directory.join("owner.json");
        let mut file = fs::File::create_new(&tmp)?;
        let result = (|| {
            file.write_all(&bytes)?;
            file.sync_all()?;
            // The first registration must never replace an existing owner.
            if initial {
                fs::hard_link(&tmp, owner)
            } else {
                fs::rename(&tmp, owner)
            }
        })();
        if initial || result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        Ok(result?)
    }

    fn verify(
        &self,
        state: &mut State,
        root: &pg::MandateEnvelope,
        issuing: bool,
    ) -> Result<pg::VerifiedMandateChain> {
        let chain = pg::verify_mandate_chain(pg::VerifyMandateChainParams {
            chain: std::slice::from_ref(root),
            expected_rp_id: &self.rp,
            expected_origins: std::slice::from_ref(&self.origin),
            credential_store: &mut state.credentials,
            revocation_store: &state.replay,
            now: now(),
            update_sign_count: issuing,
        })?;
        ensure!(
            chain.leaf_agent_jkt == self.agent.jkt()
                && chain.subject == OWNER
                && chain.expires_at > now()
        );
        Ok(chain)
    }

    pub(crate) async fn command(&self, cmd: Command) -> Result<Value> {
        let mut s = self.state.lock().await;
        let state = &mut *s;
        if state
            .pending
            .as_ref()
            .is_some_and(|p| p.resume.is_closed() || p.record.expires_at <= now())
        {
            state.pending = None;
        }
        match cmd {
            Command::Status => {
                let granted = state
                    .mandate
                    .as_ref()
                    .map(|m| m.payload())
                    .filter(|p| p.expires_at() > now());
                let tools: Vec<_> = self
                    .tools
                    .iter()
                    .map(|t| json!({"scope":t.name,"server":t.server,"tool":t.remote_name}))
                    .collect();
                return Ok(
                    json!({"rp":self.rp,"credential":state.credential_id,"tools":tools,
                    "grant":granted,"pending":state.pending.as_ref().map(|p| &p.display)}),
                );
            }
            Command::Register { code } => {
                ensure!(
                    state.credential_id.is_none()
                        && pg::constant_time_str_eq(&code, &registration_code(&self.directory)?)
                );
                let (mut options, registration) = self.webauthn.start_passkey_registration(
                    Uuid::new_v4(),
                    OWNER,
                    "by-human",
                    None,
                )?;
                options
                    .public_key
                    .pub_key_cred_params
                    .retain(|p| p.alg == -7);
                let value = serde_json::to_value(options)?;
                let challenge = value["publicKey"]["challenge"]
                    .as_str()
                    .context("registration challenge")?
                    .to_owned();
                state.registration = Some(Registration {
                    state: registration,
                    deadline: now() + 120,
                    code_hash: pg::sha256_base64url(code.as_bytes()),
                    challenge,
                });
                return Ok(value);
            }
            Command::Save {
                code,
                challenge,
                credential,
            } => {
                ensure!(
                    state.credential_id.is_none()
                        && pg::constant_time_str_eq(&code, &registration_code(&self.directory)?)
                );
                // Reject stale save completions before consuming the active registration session.
                ensure!(
                    state
                        .registration
                        .as_ref()
                        .is_some_and(|r| pg::constant_time_str_eq(&challenge, &r.challenge))
                );
                let Registration {
                    state: registration,
                    deadline,
                    code_hash,
                    ..
                } = state.registration.take().context("registration")?;
                ensure!(
                    deadline > now()
                        && pg::constant_time_str_eq(
                            &code_hash,
                            &pg::sha256_base64url(code.as_bytes())
                        )
                );
                let key: Credential = self
                    .webauthn
                    .finish_passkey_registration(&credential, &registration)?
                    .into();
                ensure!(key.user_verified && key.cred.type_ == COSEAlgorithm::ES256);
                let COSEKeyType::EC_EC2(ec) = key.cred.key else {
                    anyhow::bail!("ES256 required")
                };
                ensure!(ec.x.len() == 32 && ec.y.len() == 32);
                let registered = pg::StoredCredential {
                    credential_id: pg::base64url_encode(&key.cred_id),
                    subject: OWNER.into(),
                    rp_id: self.rp.clone(),
                    alg: pg::CoseAlgorithm::Es256,
                    public_key_jwk: pg::PublicJwk {
                        kty: "EC".into(),
                        crv: "P-256".into(),
                        x: pg::base64url_encode(&ec.x),
                        y: Some(pg::base64url_encode(&ec.y)),
                        alg: Some("ES256".into()),
                    },
                    sign_count: key.counter,
                    label: None,
                    created_at: now(),
                    last_used_at: None,
                };
                self.publish_owner(&registered, true)?;
                state.credential_id = Some(registered.credential_id.clone());
                state.credentials.save_credential(registered);
                if fs::remove_file(self.directory.join("register.code")).is_err() {
                    eprintln!("by-human: owner registered, remove the unused register.code file");
                }
            }
            Command::Propose {
                scopes,
                step_up,
                minutes,
            } => {
                ensure!(state.credential_id.is_some() && (1..=1440).contains(&minutes));
                ensure!(!scopes.is_empty() || !step_up.is_empty());
                ensure!(
                    scopes
                        .iter()
                        .chain(&step_up)
                        .all(|name| self.tools.iter().any(|t| &t.name == name))
                );
                ensure!(!scopes.iter().any(|name| step_up.contains(name)));
                let issued_at = now();
                let payload = pg::create_root_mandate_payload(pg::CreateRootMandateParams {
                    mandate_id: None,
                    subject: OWNER.into(),
                    rp_id: self.rp.clone(),
                    agent_jkt: self.agent.jkt().into(),
                    scopes,
                    step_up_scopes: step_up,
                    constraints: Default::default(),
                    max_depth: 0,
                    issued_at,
                    expires_at: issued_at + minutes * 60,
                })?;
                let challenge =
                    pg::compute_mandate_digest(&pg::MandatePayload::Root(payload.clone()))?;
                state.proposal = Some(Proposal {
                    payload,
                    challenge: challenge.clone(),
                });
                return Ok(json!({"challenge":challenge}));
            }
            Command::Grant {
                challenge,
                assertion,
            } => {
                // Reject stale assertions before consuming a newer proposal slot.
                ensure!(
                    state
                        .proposal
                        .as_ref()
                        .is_some_and(|p| pg::constant_time_str_eq(&challenge, &p.challenge))
                );
                let Proposal { payload, .. } = state.proposal.take().context("proposal")?;
                ensure!(now() < payload.issued_at + 120);
                let root = pg::MandateEnvelope::Root(pg::build_root_mandate_envelope(
                    payload,
                    self.agent.public_jwk().clone(),
                    assertion,
                ));
                self.verify(state, &root, true)?;
                self.save_counter(state)?;
                state.pending = None;
                state.mandate = Some(root);
            }
            Command::Revoke { mandate_id } => {
                ensure!(!mandate_id.is_empty());
                let Some(current) = state.mandate.as_ref() else {
                    return Ok(json!({}));
                };
                ensure!(pg::constant_time_str_eq(
                    &mandate_id,
                    current.payload().mandate_id()
                ));
                // No API accepts a chain from outside. Dropping the matching root
                // invalidates its waiters without disturbing an unrelated replacement proposal.
                state.mandate = None;
                state.pending = None;
            }
            Command::Decide {
                id,
                assertion,
                approve,
            } => {
                ensure!(
                    state
                        .pending
                        .as_ref()
                        .is_some_and(|p| p.record.approval_id == id)
                );
                let mut pending = state.pending.take().context("pending")?;
                let (_, proof) = pg::decide_step_up_approval(
                    &mut pending.approvals,
                    &mut state.credentials,
                    pg::DecideStepUpParams {
                        approval_id: &id,
                        decision: if approve {
                            pg::ApprovalDecision::Approve
                        } else {
                            pg::ApprovalDecision::Reject
                        },
                        assertion: &assertion,
                        expected_rp_id: &self.rp,
                        expected_origins: std::slice::from_ref(&self.origin),
                        proof_ttl_seconds: 10,
                        now: now(),
                    },
                )?;
                self.save_counter(state)?;
                if !approve {
                    return Ok(json!({}));
                }
                ensure!(
                    pending
                        .resume
                        .send((pending.approvals, proof.context("proof")?))
                        .is_ok()
                );
            }
        }
        Ok(json!({}))
    }
}

fn registration_code(directory: &std::path::Path) -> Result<String> {
    let code = fs::read_to_string(directory.join("register.code"))?;
    let code = code.trim();
    ensure!(code.len() == 64 && code.bytes().all(|c| c.is_ascii_hexdigit()));
    Ok(code.to_owned())
}

// Keep revocation and the durable dispatch reservation in a single order.
pub(crate) struct Permit<'a> {
    _guard: tokio::sync::MutexGuard<'a, State>,
    pub deadline: i64,
}

impl Gate {
    pub(crate) async fn authorize(
        &self,
        run: Uuid,
        call: &ToolCall,
        cancel: &CancellationToken,
    ) -> crate::engine::Result<Permit<'_>> {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(EngineError::cancelled()),
            result = self.check(run,call) => result.map_err(|_| DENIED),
        }
    }

    async fn check(&self, run: Uuid, call: &ToolCall) -> Result<Permit<'_>> {
        let tool = self
            .tools
            .iter()
            .find(|t| t.name == call.name)
            .context("scope")?;
        let mut state = self.state.lock().await;
        let root = state.mandate.clone().context("grant")?;
        let grant = self.verify(&mut state, &root, false)?;
        let mut deadline = grant.expires_at;
        let body = json!({"run":run,"server":tool.server,"tool":tool.remote_name,"call":call});
        let bytes = serde_json::to_vec(&body)?;
        let hash = pg::compute_body_hash(Some(&bytes));
        let url = format!("{}{PATH}", self.origin);
        if grant.step_up_scopes.contains(&call.name) {
            let mut approvals = MemoryStore::new();
            let arguments = serde_json::to_string_pretty(&call.arguments)?;
            let summary: pg::ActionSummary = serde_json::from_value(json!({
                "title":tool.remote_name,"resource":tool.server,"description":arguments
            }))?;
            let key = Uuid::new_v4().to_string();
            let start = now();
            deadline = deadline.min(start + 90);
            let (record, _) = pg::create_step_up_approval(
                &mut approvals,
                pg::CreateStepUpApprovalParams {
                    rp_id: self.rp.clone(),
                    base_url: self.origin.clone(),
                    approver_base_url: None,
                    root_mandate_id: grant.root_mandate_id.clone(),
                    mandate_id: grant.leaf_mandate_id.clone(),
                    subject: OWNER.into(),
                    agent_jkt: grant.leaf_agent_jkt.clone(),
                    agent_name: None,
                    idempotency_key: key.clone(),
                    method: "POST".into(),
                    path: PATH.into(),
                    body_hash: hash.clone(),
                    scope: call.name.clone(),
                    summary: summary.clone(),
                    ttl_seconds: deadline - start,
                    retry_after_ms: 1000,
                    now: start,
                },
            )?;
            // Send the exact serialized arguments, including integers outside
            // JavaScript's safe range. The browser never resubmits the action.
            let display = json!({"run":run,"server":tool.server,"tool":tool.remote_name,
                "arguments":arguments,
                "id":record.approval_id,"challenge":record.action_digest,"expires":deadline});
            let (resume, wait) = oneshot::channel();
            state.pending = Some(Pending {
                record,
                approvals,
                display,
                resume,
            });
            drop(state);
            let (mut approvals, proof) =
                tokio::time::timeout(Duration::from_secs((deadline - start).try_into()?), wait)
                    .await??;
            state = self.state.lock().await;
            ensure!(state.mandate.as_ref() == Some(&root));
            self.verify(&mut state, &root, false)?;
            pg::verify_and_consume_approval_proof(
                &mut approvals,
                pg::VerifyApprovalProofParams {
                    approval_proof: &proof,
                    rp_id: &self.rp,
                    method: "POST",
                    path: PATH,
                    body_hash: &hash,
                    summary,
                    agent_jkt: &grant.leaf_agent_jkt,
                    root_mandate_id: &grant.root_mandate_id,
                    idempotency_key: &key,
                    now: now(),
                },
            )?;
        } else {
            ensure!(grant.scopes.contains(&call.name));
        }
        // This is a local request boundary. Never forward proofs to the peer.
        let (proof, _) = pg::create_dpop_proof(pg::CreateDpopParams {
            key_pair: &self.agent,
            method: "POST",
            url: &url,
            body: Some(&bytes),
            iat: now(),
            jti: None,
        })?;
        pg::verify_dpop_proof(pg::VerifyDpopParams {
            proof: &proof,
            expected_method: "POST",
            expected_url: &url,
            expected_body_hash: &hash,
            public_jwk: &grant.leaf_agent_public_key,
            agent_jkt: &grant.leaf_agent_jkt,
            jti_store: &mut state.replay,
            now: now(),
            max_age_seconds: 60,
            clock_skew_seconds: 15,
        })?;
        ensure!(now() < deadline);
        Ok(Permit {
            _guard: state,
            deadline,
        })
    }
}

#[cfg(test)]
mod tests;
