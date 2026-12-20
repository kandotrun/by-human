# MCP permissions with passgrant

[日本語](#パスキーでmcpの操作を許可する)

Adding `passgrant` to the MCP configuration protects **every configured MCP
tool**. Calls start blocked. The owner can delegate listed tools for 1–1440
minutes, optionally requiring a passkey for each call. Discovery, the clock,
hosted search, browser login and OpenAI login are unchanged. Without this
setting the existing allowlist alone controls MCP access.

## Set up one owner

1. Use a new private directory outside the repository. Run as the user that
   runs by-human. This example creates a single-use registration code.

   ```sh
   umask 077
   mkdir -m 700 "$HOME/.by-human-owner"
   openssl rand -hex 32 > "$HOME/.by-human-owner/register.code"
   ```

2. In [the MCP file](mcp.md), add this property at the top level alongside
   `servers`. Substitute the absolute directory path. Keep the listener on
   `127.0.0.1:4310`. Choose **one** browser origin for registration,
   delegation and approval.

   ```json
   "passgrant": {
     "origin": "http://localhost:4310",
     "directory": "/absolute/path/to/.by-human-owner"
   }
   ```

   For a private Tailscale Serve page, set both `origin` and
   `BY_HUMAN_PUBLIC_ORIGIN` to its exact HTTPS origin, without a trailing
   slash. The hostname is the WebAuthn RP ID. An IP address, a mismatched
   origin, a missing code and credential, or invalid owner data prevents
   startup. Building requires OpenSSL development files and pkg-config.

3. Start `serve`, open that browser origin and sign in normally. Select
   **MCP**. Read `register.code` privately and enter it only in the registration
   field. Create an ES256 passkey with user verification. The server saves
   the public credential and counter in `owner.json` and removes the code.
   Never send the code in chat, log request bodies or share the directory.

## Delegate, approve and revoke

Choose each tool's mode and duration under **MCP** and confirm with the
registered passkey. A new delegation replaces the previous one. A direct
grant covers any schema-valid arguments for that tool. For per-call approval,
open the waiting request in the affected chat. Check the server, tool and
full JSON arguments. Approve once or reject with your passkey. Stop works
without a passkey. The wait is limited to 90 seconds, the remaining grant
and the remaining run time, whichever ends first. A waiting call occupies
the single runner. An interrupted wait cannot resume. If the tool was
already dispatched and its outcome is unknown, use the existing
[receipt review](web-chat.md). Review never replays a call.

Use **委任を取り消す** in the signed-in owner panel to revoke immediately.
Restarting also clears grants and pending requests. To replace a passkey or
change origin, stop the server and repeat setup with a new private directory
and fresh code. A browser session alone cannot replace the credential.
To return to allowlist-only execution, remove the entire `passgrant` property
and restart. This removes the additional protection.

The integration uses the [passgrant Rust core](https://github.com/kandotrun/passgrant/tree/0579116218a56896693249c6b59b0604b33cab01)
inside by-human. It verifies a depth-zero mandate, a local DPoP proof and,
where required, a single-use approval bound to the run, call, server, tool
and parsed arguments. It exposes no public passgrant relay and sends no
proofs or private keys to the model or MCP peer. Tool arguments and receipts
retain their existing visibility and storage rules. Keep secrets out of tool
arguments. Only use trusted stdio programs, which run as your OS user and
can access your files.

## パスキーでMCPの操作を許可する

MCP設定に `passgrant` を追加すると、すべてのMCPツールが委任するまで使えなくなります。
委任できるのは `tools` に指定した操作だけです。ツールの一覧取得、内蔵の時計、Web検索、
チャットとOpenAIへのログインは従来どおりです。

### 初回登録

1. by-humanを動かすユーザーで、リポジトリの外に所有者専用のディレクトリを作ります。
   ページ上部のシェルコマンドでディレクトリと登録コードを作成できます。
   ビルドにはOpenSSLの開発用ファイルとpkg-configが必要です。
2. [MCP設定ファイル](mcp.md)の `servers` と同じ階層に、上の例の `passgrant` を追加します。
   `directory` には作成したディレクトリの絶対パスを指定してください。
3. 待ち受け先は `127.0.0.1:4310` のままにします。ブラウザで開くアドレスを
   `origin` に指定してください。同じパソコンで使う場合は `http://localhost:4310` です。
   自分専用のTailscale Serveを使う場合は、末尾のスラッシュを除いたHTTPSのアドレスを
   `origin` と `BY_HUMAN_PUBLIC_ORIGIN` の両方に指定します。ホスト名がWebAuthnのRP IDになります。
4. `serve` を起動し、指定したアドレスでチャットにログインします。
   「MCP」を開き、`register.code` の内容を登録コード欄にだけ入力してください。
   本人確認に対応したES256のパスキーを登録すると、公開鍵とカウンターが `owner.json` に保存され、
   登録コードのファイルは削除されます。登録から委任、承認まで同じアドレスを使ってください。

### 委任と個別承認

「MCP」でツールごとに「許可しない」「毎回承認する」「期限まで許可する」から選び、
1〜1440分の範囲で時間を指定して「パスキーで委任」を押します。
新しい委任は前の委任を置き換えます。「期限まで許可する」を選んだツールは、
入力形式に合う引数なら個別の確認なしで実行できます。

「毎回承認する」を選んだ場合は依頼した会話で「承認待ちの操作を確認」を開きます。
サーバー名、ツール名、引数の全文を確認し、パスキーで承認するか拒否してください。
承認は表示された操作に一度だけ使えます。「停止」にはパスキーは不要です。

承認待ちは最長90秒です。委任の期限か処理全体の制限時間を迎えると、その時点で終了します。
待っている間はほかの会話の処理も進みません。送信前に中断した操作は再開しません。
送信後に結果が分からなくなった場合は[実行記録を確認](web-chat.md)してください。
確認しても操作は再実行されません。

### 取り消しと登録の変更

ログインした状態で「MCP」の「委任を取り消す」を押すと委任が失効します。
サーバーを再起動しても委任と承認待ちの操作は消えます。
パスキーやアドレスを変更するには、サーバーを停止し、新しいディレクトリと登録コードで
初回登録をやり直してください。ログインだけではパスキーを交換できません。
設定から `passgrant` を削除して再起動すると、個別承認がなくなり、従来の許可リストだけで実行できます。

登録コードや秘密情報をチャットやツールの引数に入力しないでください。
リクエスト本文をログに残さないでください。引数や実行結果の保存方法は従来どおりです。
stdioのプログラムは同じユーザーのファイルを読めるため、信頼できるものだけを指定してください。
