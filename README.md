# Beer · 个人写作工作台

在 [DeepSeek Harness](https://www.deepseek.com/download/) 里管理日程、素材、录音与文章。中间是可搜索、可编辑的 Markdown 文件，右边是宿主原生 AI 对话。先选一个空文件夹就能开始，已有的 Obsidian 库也能用。

**[下载 Beer 0.2.0 安装包](https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.0.tgz)**　[校验和](dist/beer-workbench-0.2.0.tgz.sha256)　[安装与回退](beer/README.md)　[测试记录](docs/verification-0.2.0.md)

![官方 Mac 客户端中的 Beer，首页显示日程和月历，原生对话在右侧](docs/screenshots/beer-mac-0.2.0.png)

*官方 macOS 客户端实测。图中是测试资料库和本机模拟模型的回复，顶栏仅显示库名。*

## 三步试用

1. 打开官方 **DeepSeek Harness 0.4.0-rc.2**，在左栏选「插件 → 添加插件」。
2. 复制下方完整链接，粘到「插件包名」里。确认来源后点击「安装 → 立即启用」，若宿主提示重启，按提示操作。
3. 在左栏打开 **Beer**，选一个文件夹。点击「素材 → 新建素材」，写几句话并保存。重启后在顶部搜索框输入正文中的一个词，打开结果即可继续编辑。

**复制这个安装地址**

```text
https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.0.tgz
```

如果宿主无法访问 GitHub，可以在[安装包页面](dist/beer-workbench-0.2.0.tgz)下载 .tgz，保存到固定位置，无需解压。用文件的完整路径代替上面的链接。Mac 的访达中选中文件，按 **⌥⌘C** 即可复制路径。

本地录入无需模型密钥、博客、服务器、Node.js 或 Obsidian。要用右侧对话，请在宿主里选择模型并授权对应的工作区。首次试用建议新建一个空目录，方便检查生成的文件。

## 哪些功能需要连接

| 你想做的事 | 需要什么 |
| --- | --- |
| 记录日程、保存文字和网址、编辑文章、搜索、从回收站恢复 | 本机资料库 |
| 让 AI 整理素材、做每日计划、辅助写作或复盘 | 宿主模型与工作区授权。Beer 提供四个技能，工具按能力开放 |
| 从普通网页提取正文 | 在 Beer 设置里单独启用网页采集 |
| 处理录音、视频和图文，使用未知之境 | [Home](home/README.md) 按任务调度 [BeeBox](https://github.com/HUA1255/beebox)、[Brew](https://github.com/HUA1255/brew) 和原件存储 |
| 收日程提醒邮件 | 独立的[发信服务](cloud/reminder/README.md)。任务完成通知由 Home 另行接入 |
| 按平台风格改写、发布到博客 | 分别配置 OpenCode Go 和 Rin。也可以自己编辑、手动发布并回填链接 |

连接默认关闭，逐个配置即可。面板保存外部服务凭据依赖 macOS 钥匙串。Linux 仅做过开发版工作台与对话测试，未验证带凭据的外部服务。仓库内的网关与发信服务分别维护，功能取决于所部署的版本。详见[旧版兼容与录音恢复](beer/recording-sync.md)。

### 社区版用户

0.2.0 面向官方宿主。社区版 DSH Desktop 仍可下载 [0.1.31](https://github.com/HUA1255/beer-platform/releases/tag/v0.1.31)，[对应文档和旧界面](https://github.com/HUA1255/beer-platform/tree/v0.1.31) 保留在原版中。两种宿主分别安装。请先试用资料库副本，确认后再交接重复日程推进和录音自动取回。一个任务只留一个自动写入方。旧宿主的对话和登录信息不会迁移。

## 开发与验证

业务逻辑在 [beer/src/modules](beer/src/modules)，面板在 [beer/client](beer/client)。[宿主入口](beer/src/index.js) 把同一份业务上下文交给 HTTP 接口、[AI 工具](beer/src/tools.js) 和自动任务。[技能](beer/src/skills.js) 描述四个工作流。[连接管理](beer/src/services.js) 负责服务地址、授权和停用。

使用 Node.js 22 或更新版本。在仓库根目录运行下面的命令，可从发行源码重新打包。

```sh
cd beer
npm ci --ignore-scripts
npm run check
npm pack --offline --ignore-scripts
```

[端到端测试说明](beer/e2e/README.md) 使用官方宿主和临时资料库。用 `npm run demo` 可在浏览器预览示例库，所需 React 从 cdnjs 加载。演示里的宿主对话和远端结果由示例数据提供，勿输入真实凭据。

[MIT](LICENSE) · [编辑器第三方许可](beer/THIRD_PARTY_NOTICES.md)
