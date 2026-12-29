# 官方 DSH Web 端到端验收

使用可运行 DSH 0.4.0-rc.2 的 Node.js（实测 24.24.0）、npm 和 Chrome 或 Chromium。运行环境与 Beer 运行依赖分离。在 beer/ 目录准备一次性工具目录，安装验收工具需要网络。

```sh
export BEER_E2E_RUNTIME="$(mktemp -d)"
npm install --prefix "$BEER_E2E_RUNTIME" --no-audit --no-fund --ignore-scripts --save-exact \
  @deepseek-ai/dsh@0.4.0-rc.2 pnpm@10.29.3 playwright-core@1.66.1
npm run test:web -- /absolute/path/beer-workbench-0.2.0.tgz
```

macOS 默认使用 Google Chrome，Linux 默认使用 /usr/bin/chromium。可用 BEER_E2E_CHROME 指定可执行文件。已有验收工具时将 BEER_E2E_RUNTIME 指到含 node_modules 的目录即可。只测试可信的本地成品。

脚本每次创建空白 HOME、DSH_HOME、文稿目录、Web profile、浏览器上下文、两个测试库和回环端口。以官方 CLI 的 plugin add --offline 安装指定包。通过测试进程的 SSH_TTY 让官方宿主启用应用内文件夹浏览器，也会验收手动输入路径。浏览器请求限于本机宿主，模型使用本机 Messages API 模拟器和占位密钥，不消耗在线模型额度。脚本没有拦截 Beer 的后端、工作区、会话或工具接口。宿主自身的全部网络行为需要另在隔离网络中验证。

- 从侧栏打开 Beer，选择空文件夹，核对九个固定分页并添加自定义分页。
- 将中文日程送进原生对话，折叠、切页、编辑、发送。模拟器在第一段后等待测试收起对话栏，再继续完整回复。
- 同时打开两个窗口。在另一窗口更换资料库，验证旧窗口无法写入新库并保留表单草稿。
- 验证新对话、两库切换和原会话恢复。通过面板添加待办，用原生技能和工具读回，确认四个技能可见。
- 拦住读取请求，验证切页立即显示上次内容、写入和删除后不出现旧内容、Home 不回应时首页照常且录音轮询不叠加。Home 状态由浏览器侧模拟。
- 新建文字素材，重启宿主，在新浏览器上下文恢复会话并搜索、用 CodeMirror 编辑。禁用和卸载后从文件系统读回 Markdown。
- 核对匿名请求被拒绝、未配置的机器状态和额度不被查询、没有自动取回录音请求。结束时关闭子进程并删除临时资料。

脚本成功退出证明的是官方 Web 链路。桌面验收还需要独立的操作系统环境。panel.mjs 里的 verifyPanel、verifyTools、verifyCreateMaterial、verifyRestart 和 verifyFiles 可在桌面测试中复用。桌面传入 manual: true 走手动路径，不会操作原生系统文件选择器。
