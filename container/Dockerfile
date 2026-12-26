# agent-cloud の試作: t3 のサーバーと Claude Code を1つのコンテナで動かす
# Cloudflare Containers は linux/amd64 を求めるので、ビルドは --platform linux/amd64 で行う
FROM node:24-trixie-slim

# t3 の Linux 用ネイティブモジュールは libatomic1 にリンクしている（docs.docker.com の t3-code 連携の文書）
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates libatomic1 ripgrep curl procps tini \
  && rm -rf /var/lib/apt/lists/*

# t3 0.1.16 は gh の 2.81.0 以降を求める。Debian の gh は 2.46.0 なので、公式の deb を入れる
ARG GH_VERSION=2.107.0
ARG GH_SHA256=eef63efde703127117947baa68b4b21d29b3959a839a5ff131bcbad5e1967ba2
RUN curl -fsSL -o /tmp/gh.deb "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.deb" \
  && echo "${GH_SHA256}  /tmp/gh.deb" | sha256sum -c - \
  && dpkg -i /tmp/gh.deb && rm /tmp/gh.deb

# 版を上げるときは scripts/project-link-check.sh を流す。戻す処理が、t3 の文書に無い口を使う（docs/08）
ARG T3_VERSION=0.1.16
ARG CLAUDE_CODE_VERSION=2.1.347
RUN npm install -g "t3@${T3_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && npm cache clean --force

# t3 の画面で選べる Codex と Antigravity CLI（agy）。t3 の画面から入れると $HOME の下に入り、退避の外なので止めるたびに消える。
# 版を固めてイメージに焼き、$HOME の外に置く。restore は退避に入る場所を丸ごと消してから戻すため（docs/09）
ARG CODEX_VERSION=0.178.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}" && npm cache clean --force \
  && codex --version | grep -qxF "codex-cli ${CODEX_VERSION}"
# agy は、Google の配布の manifest（antigravity-cli-auto-updater の manifests/linux_amd64.json）が示す URL と sha512 で固める
ARG AGY_VERSION=1.5.32
ARG AGY_BUILD=1.5.32-6473668667244544
ARG AGY_SHA512=f6ad9a71eaedf44327e9923336b5997566d2c42a960871b7dc900b38fd6a8087b37f5d2a69d155ef885292c76de655cd70d0c4c29c9e0f5592bb7f6895125545
RUN curl -fsSL -o /tmp/agy.tgz "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_BUILD}/linux-x64/cli_linux_x64.tar.gz" \
  && echo "${AGY_SHA512}  /tmp/agy.tgz" | sha512sum -c - \
  && mkdir -p /opt/antigravity-cli && tar -xzf /tmp/agy.tgz -C /opt/antigravity-cli && rm /tmp/agy.tgz \
  && chown -R root:root /opt/antigravity-cli && ln -s /opt/antigravity-cli/antigravity /usr/local/bin/agy \
  && agy --version | grep -qxF "${AGY_VERSION}"

# Void の sandbox.files が使う補助のバイナリ。版は node_modules/@cloudflare/sandbox に合わせる（test/versions.test.ts が確かめる）
# 本物は /usr/local/libexec に置き、/usr/local/bin には capability を外してから起こすラッパーを置く（sandbox-shim.sh）
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/libexec/sandbox-shim
# Void は起動のたびに mkdir -p /workspace を走らせ、exec の既定の cwd にする
RUN mkdir -p /workspace && chown node:node /workspace

# root では動かさない。t3 の文書（docs/user/remote-access.md）が root での実行を避けるよう書いている。
# Claude Code が root で bypassPermissions を断るかは、この試作では試していない
USER node
ENV HOME=/home/node
WORKDIR /home/node
# npm の t3 は 24KB の起動役で、最初の起動で GitHub Release から約 530MB の実行環境を ~/.t3/runtime に落とす。
# 起動のたびに落とさないよう、ビルドの時に1回走らせてイメージに焼く
#
# Worker は t3 の画面をコンテナから返さず、Assets から返す（GHSA-78gf）。Assets に入れるものと、焼いた t3 の画面が同じことを確かめてから、
# 同じ RUN の中で画面のファイルを消す。別の RUN で消しても、前の層に残って小さくならない（docs/09 の「使わないファイルを消す」）。
# index.html は残す。無いと t3 が / に 503 を返し、t3 が立ったかを / で見る Worker と台本が待ち続ける。
# libggml-vulkan.so は GPU 用で、libvulkan.so.1 の無いこのイメージでは読み込めない。音声の文字起こしは CPU 用で動く
USER root
COPY t3-client.json t3-client-check.mjs /opt/agent-cloud/
USER node
RUN t3 --version && R="/home/node/.t3/runtime/versions/${T3_VERSION}" && test -f "$R/.install-complete" \
  && node /opt/agent-cloud/t3-client-check.mjs "$R/client" /opt/agent-cloud/t3-client.json \
  && find "$R/client" -type f ! -name index.html ! -iname '*license*' -delete && find "$R/client" -type d -empty -delete \
  && test -s "$R/client/index.html" && test -s "$R/client/third-party-licenses.json" \
  && rm "$R"/node_modules/@transcribe-cpp/*/libggml-vulkan.so
# Worker（Durable Object）が exec で呼ぶ台本と、歯止め（hooks、gh のラッパー、managed settings）。
# t3 の実行環境を焼く層より後に置き、台本を直しても 530MB の層を作り直さない。
# /opt/agent-cloud、/etc/claude-code、/usr/local/bin/gh と git は root の持ち物にし、node（Claude Code）からは書き換えられない
USER root
# repo が宣言した決まった命令（task.mjs、#92）が使う python3 と uv。~/.local は退避に入らず、止めるたびに消える（docs/09）。
# t3 の実行環境の層より後に置き、版を上げても 530MB の層を作り直さない。
# uv が Python を取りに行くと、GitHub への要求になって Worker の中継に当たる。task の命令に渡る環境変数は HOME、PATH、宣言した名前だけなので、
# 取りに行かない設定はシステムの設定ファイルに置く。repo の pyproject.toml と uv.toml の設定は、これより強い
ARG UV_VERSION=0.14.0
ARG UV_SHA256=5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL -o /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz" \
  && echo "${UV_SHA256}  /tmp/uv.tgz" | sha256sum -c - \
  && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components=1 --no-same-owner uv-x86_64-unknown-linux-gnu/uv uv-x86_64-unknown-linux-gnu/uvx && rm /tmp/uv.tgz \
  && mkdir -p /etc/uv && printf 'python-downloads = "never"\n' > /etc/uv/uv.toml \
  && uv --version | grep -q "^uv ${UV_VERSION}[ ]" && python3 --version
COPY entrypoint.sh /usr/local/bin/agent-cloud-entrypoint
# 復元、t3 の起動、ターンの有無、退避、GitHub、repo ごとの環境変数、No project の会話から対象の repo を選ぶ台本、repo が宣言した命令を走らせる台本
COPY start-t3.sh state.mjs stop-t3.sh github.mjs git-credential-agent-cloud.sh agent-context.sh secret-scan.sh repo-git.mjs repo-env.mjs repo-env-hook.sh projects.mjs project-hook.sh task.mjs /opt/agent-cloud/
COPY sandbox-shim.sh /usr/local/bin/sandbox-shim
# repo ごとの環境変数の名前を見る、足りない名前を知らせる道具。Claude Code が Bash で呼ぶ
COPY action-env.sh /usr/local/bin/action-env
# No project の会話で、対象の repo を探して始めるよう頼む道具
COPY action-project.sh /usr/local/bin/action-project
# GitHub: git と gh は、Worker が /tmp/agent-cloud/github に置くトークンを、repo の owner ごとに選んで毎回読む（docs/03）。
# 設定は /etc/gitconfig に置き、退避に入る ~/.gitconfig にも、clone のリモート URL にもトークンを入れない。
# gh は /usr/local/bin のラッパーが /usr/bin/gh より先に見つかる
COPY gh-shim.sh /usr/local/bin/gh
# git も同じ。コンテナの中の AI が pre-push を通らずに push するのを止める（docs/09）
COPY git-shim.sh /usr/local/bin/git
# t3 も同じ。コンテナの中の AI が t3 auth で T3 Code のセッションのトークンを作るのを止める（docs/09）。
# npm が置く /usr/local/bin/t3 は node_modules の起動役への symlink。先に消す。消さずに COPY すると、
# COPY が symlink をたどって本物の起動役を上書きし、起動役が自分自身を無限に exec して t3 が動かなくなる。
RUN rm -f /usr/local/bin/t3
COPY t3-shim.sh /usr/local/bin/t3
# 歯止め。PreToolUse の hook（guard.sh → guard.mjs）と git の hook（pre-push、pre-commit、repo の hook への呼び継ぎ）。
# managed settings に置くので、repo の .claude/settings.json の disableAllHooks では外れない
COPY hooks/ /opt/agent-cloud/hooks/
COPY managed-settings.json /etc/claude-code/managed-settings.json
# Codex の管理者の hook。t3 の MCP の道具での PR のマージを止める（docs/09）
COPY codex-requirements.toml /etc/codex/requirements.toml
# t3 の会話と端末は root の持ち物に書けない（start-t3.sh）。npm i -g は、退避に入らない ~/.npm-global に入れる
COPY npm-global.sh /etc/profile.d/action-npm-global.sh
RUN printf 'prefix=/home/node/.npm-global\n' > /usr/local/etc/npmrc \
  && chmod -R u=rwX,go=rX /opt/agent-cloud /etc/claude-code /etc/codex && chmod 644 /etc/profile.d/action-npm-global.sh \
  && chmod 755 /usr/local/bin/agent-cloud-entrypoint /usr/local/bin/sandbox-shim /usr/local/bin/gh /usr/local/bin/git /usr/local/bin/t3 /usr/local/bin/action-env /usr/local/bin/action-project /opt/agent-cloud/*.sh \
    /opt/agent-cloud/hooks/guard.sh /opt/agent-cloud/hooks/pre-push /opt/agent-cloud/hooks/pre-commit /opt/agent-cloud/hooks/_chain \
  && for h in applypatch-msg pre-applypatch post-applypatch prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-merge-commit post-rewrite; do \
       ln -s _chain "/opt/agent-cloud/hooks/$h"; done \
  && chown -R root:root /opt/agent-cloud /etc/claude-code /usr/local/bin/gh /usr/local/bin/git /usr/local/bin/t3 /usr/local/bin/action-env /usr/local/bin/action-project /etc/codex \
  && git config --system credential.https://github.com.helper /opt/agent-cloud/git-credential-agent-cloud.sh \
  && git config --system credential.https://github.com.useHttpPath true \
  && git config --system include.path /tmp/agent-cloud/github/gitconfig \
  && git config --system core.hooksPath /opt/agent-cloud/hooks
USER node
EXPOSE 3780
# PID 1 が node だと git の子プロセスが <defunct> のまま残った（ps で確認）。tini に刈り取らせる
ENTRYPOINT ["/usr/bin/tini", "--"]
# Cloudflare では待つだけにして、Worker が復元の後に start-t3.sh を exec で呼ぶ
# （Void の sandbox は起動時に環境変数を渡せないので、鍵は exec の env で渡す）。
# 手元の docker で t3 を直接立てるときは /usr/local/bin/agent-cloud-entrypoint を渡す
CMD ["sleep", "infinity"]
