# Beer 端到端验收

## 固定版本的 Home

Beer 单元测试只依赖本仓库，进入 `beer/` 后运行 `npm ci` 和 `TZ=Asia/Shanghai npm run check`。HTTP 联调和任务中心验收还需要 Git、OpenSSL 命令行、uv 及 [Home](https://github.com/HUA1255/dsh-home) 的独立检出。下面从 `beer/` 执行，使用支持 `tls.setDefaultCACertificates` 的 Node（推荐 24.24.0）和 Bash。首次安装需网络或缓存。

```sh
export TZ=Asia/Shanghai
npm ci
export BEER_E2E_HOME="$(mktemp -d)"
git clone --no-checkout https://github.com/HUA1255/dsh-home.git "$BEER_E2E_HOME"
git -C "$BEER_E2E_HOME" checkout --detach "$(node e2e/check-home.mjs --ref)"
node e2e/check-home.mjs
(cd "${BEER_E2E_HOME:?}" && uv sync --frozen)
node --test e2e/home.mjs e2e/links.mjs
```

[版本文件](home.sha)只用于联调。本地也可直接设置 `BEER_E2E_HOME` 指向同一提交的干净仓库根目录（绝对路径）。[检查脚本](check-home.mjs)会核对 Git 版本和工作树，逐项比对[链接样例](../../contracts/link_platforms.json)和 [v1 契约](../../contracts/v1/README.md)中的七份 JSON。版本或内容不符时测试会停止。HTTP 测试使用本地真实服务、临时数据库和模拟节点。任务中心测试可复用这个目录。两组测试完成后可删除本次临时检出。

升级时先确认 Home 上游的目标提交通过测试，再将其完整小写提交号写入 `home.sha`。逐项审查样例变化，在同一个 PR 更新消费样例及相关逻辑，复跑上述检查、单测和下文两组 Web 验收。回退时一并撤销此次升级，重新检出旧提交并复跑。联调版本的改变不会更新线上服务或迁移资料。网关独立部署见 [Home 部署与回退](https://github.com/HUA1255/dsh-home#部署与回退)。

## 官方 DSH Web 端到端验收

使用可运行 DSH 的 Node.js（^24.22.3 或 >=26.13.1，实测 24.24.0）、npm 和 Chrome 或 Chromium。运行环境与 Beer 运行依赖分离。在 beer/ 目录准备一次性工具目录，安装验收工具需要网络。测其他 DSH 版本时改下面的版本号。

```sh
export BEER_E2E_RUNTIME="$(mktemp -d)"
npm install --prefix "$BEER_E2E_RUNTIME" --no-audit --no-fund --ignore-scripts --save-exact \
  @deepseek-ai/dsh@0.4.0-rc.2 pnpm@10.29.3 playwright-core@1.66.1
```

在 `beer/` 下把当前版本打包到临时目录。两组 Web 验收在同一个 Bash 会话里共用这个包。

```sh
pack_dir="$(mktemp -d)" &&
  pack_name="$(npm pack --silent --pack-destination "$pack_dir")" &&
  beer_tgz="$pack_dir/$pack_name" &&
  npm run test:web -- "$beer_tgz"
```

macOS 默认使用 Google Chrome，Linux 默认使用 /usr/bin/chromium。可用 BEER_E2E_CHROME 指定可执行文件。已有验收工具时将 BEER_E2E_RUNTIME 指到含 node_modules 的目录即可。只测试可信的本地成品。

脚本每次创建空白 HOME、DSH_HOME、文稿目录、Web profile、浏览器上下文、两个测试库和回环端口。以官方 CLI 的 plugin add --offline 安装指定包。通过测试进程的 SSH_TTY 让官方宿主启用应用内文件夹浏览器，也会验收手动输入路径。浏览器请求限于本机宿主，模型使用本机 Messages API 模拟器和占位密钥，不消耗在线模型额度。脚本没有拦截 Beer 的后端、工作区、会话或工具接口。宿主自身的全部网络行为需要另在隔离网络中验证。

- 从侧栏打开 Beer，选择空文件夹，核对九个固定分页并添加自定义分页。
- 缩小窗口，核对顶栏只占一行、放不下的分页收进「更多」，放大后恢复。
- 将中文日程送进原生对话，折叠、切页、编辑、发送。模拟器在第一段后等待测试收起对话栏，再继续完整回复。
- 同时打开两个窗口。在另一窗口更换资料库，验证旧窗口无法写入新库并保留表单草稿。
- 验证新对话、两库切换和原会话恢复。通过面板添加待办，用原生技能和工具读回，确认四个技能可见。
- 拦住读取请求，验证切页立即显示上次内容、写入和删除后不出现旧内容、托管目录等待时首页照常，目录轮询恢复后提示自行更新。此场景在浏览器侧模拟目录状态。
- 新建文字素材，重启宿主，在新浏览器上下文恢复会话并搜索、用 CodeMirror 编辑。禁用和卸载后从文件系统读回 Markdown。
- 核对匿名请求被拒绝、未配置的机器状态和额度不被查询、不发旧业务或历史读取请求。结束时关闭子进程并删除临时资料。

DSH 0.4.1 起默认使用智能体模式，模型只能直接调用 `run_code`，再在程序里调 Beer 的工具。模型模拟器按宿主提供的工具自动选择调用方式，两种模式都能测。


脚本成功退出证明的是官方 Web 链路。桌面验收还需要独立的操作系统环境。panel.mjs 里的 verifyPanel、verifyTools、verifyCreateMaterial、verifyRestart 和 verifyFiles 可在桌面测试中复用。桌面传入 manual: true 走手动路径，不会操作原生系统文件选择器。

## 任务中心与搜索

先准备上面的固定版本和 Web 验收环境。测试程序为独立的托管 Home 生成一次性回环 HTTPS 证书，使用临时 SQLite、隔离的 WebDAV 和语音节点模拟服务。只让测试进程信任该证书。宿主使用临时文件模拟钥匙串。

```sh
node e2e/tasks.mjs "${beer_tgz:?请先按上文打包 Beer}"
```

- 从 Beer 设置申请配对，在独立的 Home 管理接口核对后批准。
- 配对后直接查看历史的摘要、文字稿、字幕，播放合成录音。
- 选录音并粘贴混有不支持网址的文字，核对逐条识别结果和全部去向，一次提交，每项只派单一次。
- 强制结束宿主，待 Home 完成任务后重启。重新核对，手动存入第一条，从设置打开自动存入后由后台存入第二条，核对草稿没有丢失。等摘要写回素材后打开并搜索文字稿。
- 外部编辑、移动、删除、退出期间改动后搜索结果正确，切库不串本地任务和搜索，手动重建后结果不变。

```sh
node e2e/recovery.mjs "${beer_tgz:?请先按上文打包 Beer}"
```

- 让录音失败且不能重试，点「重新提交」后由 Home 的原件完成转写。
- 在任务、素材和搜索结果三处播放录音，搜索结果打开对应的文字稿。
- 在未知之境提交一篇，核对写回的文件。重写时取消确认就不提交。
- 每日自动写默认关闭。打开后当天不重复写，重启后保留，关闭立即生效。

`e2e/links.mjs` 不开浏览器，在真实网关上核对原任务重试、取消、重新核对、续期、分段播放、短文写回和跨天自动写。另外核对配对多年后仍有效，撤销后立即失效。

失败时可用 `BEER_E2E_SHOT` 指定截图保存位置。
