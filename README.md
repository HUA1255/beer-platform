<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.png">
  <img src="docs/assets/banner-light.png" width="100%" alt="Beer：装在 DeepSeek Harness 里的写作工作台">
</picture>

# Beer

Beer 是官方 [DeepSeek Harness](https://www.deepseek.com/download/)（DSH）的插件。在一个窗口里排日程、收素材、写文章、准备发布，右边就是 AI 对话。

选一个空文件夹就能开始，已有的 Obsidian 库也能直接用。内容都是本地 Markdown 文件，卸载插件后文件还在。写作不需要服务器，也不需要配置模型。

**[下载 0.2.1](https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.1.tgz)** · [安装](#安装) · [功能](#功能) · [架构](#架构) · [可选服务](#可选服务) · [详细说明](beer/README.md)

[![Beer 首页：左侧是日程与待办，中间是月历和正在写的文章，右侧是 AI 对话](docs/screenshots/home.png)](docs/screenshots/home.png)

## 安装

1. 打开 DeepSeek Harness（推荐 0.4.0-rc.2），选择「插件 → 添加插件」。
2. 把下面的地址粘贴到「插件包名」，点「安装」，再点「立即启用」。

   ```text
   https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.1.tgz
   ```

3. 从左栏打开 **Beer**，选一个文件夹。

连不上 GitHub 时，先把安装包[下载](https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.1.tgz)到固定位置，再粘贴文件的完整路径，不用解压。校验值见 [SHA-256](dist/beer-workbench-0.2.1.tgz.sha256)，命令行安装、升级和回退见[详细说明](beer/README.md#安装)。

## 功能

| 分页 | 做什么 |
| --- | --- |
| **首页** | 用一句话记日程，看月历、待处理的事和正在写的文章 |
| **任务中心** | 粘贴链接或拖入录音，一次提交，处理完自动存进素材库 |
| **素材** | 按类型、标签和状态查找，勾选几条放进选题 |
| **选题、文章** | 从选题写到成稿，编辑器旁边随时问 AI |
| **未知之境** | 让 AI 联网查资料，写一篇带出处的短文 |
| **发布、规则** | 改写成各平台版本，记住你常改的地方 |

**任务中心**会逐条写明每个链接怎么处理、内容发往哪里。支持 B 站、YouTube、知乎视频、公众号、小红书和 X。

[![任务中心：识别出一条 B 站视频、一篇公众号文章和一段录音，按钮显示提交 3 项](docs/screenshots/tasks-input.png)](docs/screenshots/tasks-input.png)

**AI 对话**和界面用的是同一份资料。可以让它查日程、整理素材、改稿、提交链接和录音，大多数操作直接执行，保存素材、删除日程和取消提醒会先问你。

[![写文章：左侧是文章列表，中间是编辑器，右侧是 AI 对话](docs/screenshots/editor.png)](docs/screenshots/editor.png)

<details>
<summary>动图演示和更多截图</summary>

![演示：查看日程，在任务中心提交两条链接和一段录音，自动入库后打开素材和文章](docs/screenshots/demo.gif)

![任务中心，三项处理完成并已自动存入](docs/screenshots/tasks.png)

![素材页，按类型和标签筛选九条采风资料](docs/screenshots/materials.png)

![未知之境，一篇带参考文献的短文](docs/screenshots/unknown.png)

![设置页，左侧列出全部连接，右侧是托管 Home 的配对状态](docs/screenshots/settings.png)

</details>

*截图用新安装包在官方网页版 DSH 里拍摄。《沿河散步》的资料是虚构的，转写和 AI 回复由本机模拟。*

## 架构

[![Beer 架构：DeepSeek Harness 提供对话，Beer 的工作台、AI 工具和后台任务共用一套业务逻辑，直接读写本地资料库，按需连接 Home 和其他服务](docs/assets/architecture.png)](docs/assets/architecture.svg)

- **DSH** 管会话、模型和权限。
- **Beer** 管文件和写作流程。界面、AI 工具和后台任务走同一套逻辑，读写同一个资料库。
- **虚线部分**默认关闭，只写作时全部可以不接。

当前资料库会作为 AI 的工作区，工具读到的内容会发给你在 DSH 里选的模型。

## 可选服务

Beer 可以单独使用。需要转写录音或保存链接时，再接入另外三个仓库。

[![DSH 系统全景：Beer 把录音和链接交给 Home，Home 分派给 BeeBox 和 Brew，再把成果交回 Beer](docs/assets/system.png)](docs/assets/system.svg)

| 连接 | 用途 |
| --- | --- |
| [Home](https://github.com/HUA1255/dsh-home) | 任务网关。配对一次长期有效，可用录音和视频转写、图文保存、摘要、会议纪要和研究短文。转写由 [BeeBox](https://github.com/HUA1255/beebox) 完成，采集和写作由 [Brew](https://github.com/HUA1255/brew) 完成 |
| [邮件提醒](cloud/reminder/README.md) | 日程到点发邮件，部署在 Cloudflare，代码在本仓库 |
| Rin 博客 | 确认后发布到自己的博客。知乎和小红书只生成发布包，需要手动发布 |
| OpenCode Go | 改写平台版本、归纳写作规则、查看额度 |
| 普通网页采集 | 从网址提取正文 |

在顶栏「⚙ 设置」里逐项开启。macOS 上的凭据存在钥匙串里，其他系统目前只支持本地功能。配对步骤见[按需连接服务](beer/README.md#按需连接服务)。

## 从 0.2.0 升级

安装 0.2.1 后，资料库照常使用。录音和链接改由任务中心处理，旧的 Home 地址和密钥不再使用，需要[部署新版 Home](https://github.com/HUA1255/dsh-home) 并重新配对。

社区版 0.1.31 的用户先备份资料库，再看[接手与回退](beer/README.md#从旧版接手与回退)。旧版代码和文档保留在 [v0.1.31](https://github.com/HUA1255/beer-platform/tree/v0.1.31)。

## 开发

需要 Node.js 22 或更新版本。

```sh
cd beer
npm ci
npm run check   # 语法检查和单元测试
npm run demo    # 在浏览器里试用示例资料库，不需要安装 DSH
npm pack        # 生成安装包
```

- `beer/`：插件源码、测试和演示
- `cloud/reminder/`：邮件提醒服务
- `contracts/`：与 Home 对接的接口样例
- `docs/`：配图、截图和验收记录

[端到端测试](beer/e2e/README.md) · [0.2.1 验收记录](docs/verification-0.2.1.md) · [术语表](GLOSSARY.md) · [提交问题](https://github.com/HUA1255/beer-platform/issues)

## 许可

[MIT](LICENSE)。编辑器打包了第三方开源代码，见[第三方声明](beer/THIRD_PARTY_NOTICES.md)。
