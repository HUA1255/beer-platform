<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.png">
  <img src="docs/assets/banner-light.png" width="100%" alt="Beer 0.2.0 · DeepSeek Harness 本地写作插件">
</picture>

# Beer · 个人写作工作台

**Beer 0.2.0 现可安装到官方 [DeepSeek Harness](https://www.deepseek.com/download/)（DSH）中。** 在同一个窗口里排日程、收集素材、写稿，随时在右栏和 AI 讨论。给 Beer 选一个空文件夹就能开始，已有的 Obsidian 库也能用。本地写作无需配置模型、博客或服务器。

**[下载 0.2.0](https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.0.tgz)** · [三步试用](#三步试用) · [整体架构](#整体架构) · [旧版升级](#从社区版升级)

[![官方 DeepSeek Harness 侧栏打开 Beer，中央是《沿河散步》的采风日程与月历，右栏是原生 AI 对话](docs/screenshots/0.2.0/home.png)](docs/screenshots/0.2.0/home.png)

*本页截图和动图来自官方 DSH Web 0.4.0-rc.2 和当前的 Beer 0.2.0 安装包。资料为虚构示例，原生对话接入本机模拟模型。另见 [Mac 客户端实测截图](docs/screenshots/beer-mac-0.2.0.png)（界面样式更新前拍摄）。*

## 三步试用

1. 打开官方 **DeepSeek Harness 0.4.0-rc.2**，在左栏选择「插件 → 添加插件」。这是本版[声明的宿主版本](beer/package.json)。
2. 复制下面的完整地址，粘贴到「插件包名」。核对来源后点击「安装 → 立即启用」。若提示重启，按提示操作。

   ```text
   https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.0.tgz
   ```

3. 在左栏打开 **Beer**，选一个空文件夹。点「素材 → 新建素材」，写下「早市的第一声吆喝来自渡口」并保存。在顶部搜索框输入「渡口」并回车，打开结果后就能继续编辑。

[下载 0.2.0 安装包](https://raw.githubusercontent.com/HUA1255/beer-platform/main/dist/beer-workbench-0.2.0.tgz) · [SHA-256](dist/beer-workbench-0.2.0.tgz.sha256) · [本地安装与回退](beer/README.md)

宿主无法访问 GitHub 时，可将 `.tgz` 保存到固定位置，无需解压。在「插件包名」里粘贴文件的完整路径即可。Mac 上可在访达选中文件，按 **⌥⌘C** 复制路径。

[![演示：在首页添加一条日程，让右栏的 AI 给素材分组，修改《沿河散步》的开头并保存，最后搜索「渡口」](docs/screenshots/0.2.0/demo.gif)](docs/screenshots/0.2.0/demo.gif)

*26 秒看完一次写作：记日程、问 AI、改稿、搜索。*

## 整体架构

0.2.0 从社区版 DSH Desktop 的工作台接口迁到官方 DSH 的插件接口，保留了原来的布局和右侧对话。**DSH 管会话、模型和权限，Beer 管文件和写作流程，Home 按需处理录音与链接。** 只用本地功能时，图中的虚线部分可以全部跳过。

[![Beer 架构图。官方 DSH 提供工作区和对话。Beer 的工作台、工具与后台任务共用业务逻辑，直接读写本地文件，按需访问独立服务。](docs/assets/architecture.png)](docs/architecture.svg)

| 设计 | Beer 0.1.31 · 社区版 DSH Desktop | Beer 0.2.0 · 官方 DSH |
| --- | --- | --- |
| 界面与会话 | 通过 DSH Desktop 的工作台接口嵌入对话 | 通过官方侧栏打开 Beer，右栏嵌入原生对话，按资料库和工作区恢复会话 |
| AI 操作 | 启动时注册工具 | 提供 4 个技能和 6 个基础工具。启用 Home、邮件提醒各增加 3 个工具，最多 12 个 |
| 服务配置 | 插件配置中预设部分服务地址 | 5 项连接默认关闭，可在设置里分别启停。凭据按服务地址保存到 macOS 钥匙串 |
| 自动写入 | 读取日程时推进重复事件，打开面板后轮询录音 | 两个后台任务分别授权。关掉面板仍可运行，退出宿主后暂停 |

### 同一条日程，两个入口

在首页输入「周四前交《沿河散步》初稿」。按回车，Beer 会把截止日期和任务写入 `日程.md`。想先讨论安排时，可以在右栏点「开始对话」，再点「在对话里说」。文字会进入对话草稿，等你确认后再发送。

> 首次对话需要在 DSH 里选择模型。当前资料库会作为 AI 的工作区，工具读取的内容可能发给所选模型。请先确认这个目录适合授权。

- **技能描述步骤。** 「每日计划」教模型先查日程、找冲突、提出安排。另有「素材整理」「写作流程」「每周复盘」。[查看四个技能](beer/src/skills.js)
- **工具执行操作。** 查询用 `beer_schedule_list`。新建日程时，工具先返回待确认的内容，核对后再按宿主权限批准写入。[查看工具和审批](beer/src/tools.js)
- **面板、工具和后台任务共用同一个资料库。** 在另一窗口换库后，旧窗口的保存请求会被拒绝，草稿仍留在原窗口。卸载插件也会保留已经写入的 Markdown。[查看宿主入口](beer/src/index.js) · [资料库校验](beer/src/modules/vault.js)

## 写作示例 · 从采风笔记到《沿河散步》

把渡口的时刻表、老街的路牌和早市的声音记成几条素材，请右栏按地点整理线索。打开「选题 → ＋ 新建选题」，勾选有关的素材，输入「沿河散步」后新建。以后有了新发现，可以在「素材」页点「多选素材 → 放进选题」继续补充。

[![素材页按类型和标签筛选八条采风资料，右侧按渡口、老街和早市归组](docs/screenshots/0.2.0/materials.png)](docs/screenshots/0.2.0/materials.png)

在「文章」页打开《沿河散步》，点「编辑正文」，一边改稿，一边问「我想让读者先听见码头，再看到人，开头怎么改？」选中合适的建议写进主稿，再由你确认成稿。

[![文章列表、Markdown 编辑器与右侧 AI 并排显示，作者正在修改《沿河散步》的开头](docs/screenshots/0.2.0/editor.png)](docs/screenshots/0.2.0/editor.png)

## 可选服务

点顶栏「设置」，只启用需要的连接。**右栏用的是 DSH 中选择的模型**，无需为对话单独接入 OpenCode Go。

| 连接 | 启用后可以做什么 | 数据去向 |
| --- | --- | --- |
| [Home 网关](home/README.md) | 转写录音、处理支持的平台链接，取回结果入库 | Beer 将录音或链接交给 Home。由 Home 调度 [BeeBox](https://github.com/HUA1255/beebox) 转写、[Brew](https://github.com/HUA1255/brew) 采集和摘要，并管理原件存储 |
| [邮件提醒](cloud/reminder/README.md) | 按日程到点发信 | Beer 直接向发信服务提交标题、时间和地点。任务完成通知由 Home 另行配置 |
| Rin 博客 | 确认后发布到自己的博客 | 正文和配图上传到配置的 Rin。知乎和小红书可制作发布包，需手动发布 |
| OpenCode Go | 改写平台版本、归纳写作规则、查询额度 | 按操作发送相关稿件或查询额度 |
| 普通网页采集 | 由网址提取正文 | Beer 直接请求目标网站，预览和编辑时也可能加载外链图片。关闭后仍可保存网址 |

<details>
<summary>查看新安装时的五项连接设置</summary>

![Beer 设置页，Home、邮件提醒、Rin、OpenCode Go 和普通网页采集均未启用](docs/screenshots/0.2.0/connections.png)

在 macOS 上，服务地址保存在本机配置中，凭据由钥匙串保管。其他平台的带凭据连接尚未验证。具体操作见[配置说明](beer/README.md#按需连接服务)。

</details>

### 「未知之境」需要哪些服务？

启用 Home 后，打开首页或「未知之境」会检查当天文章，需要生成时向 Home 提交任务。生成依赖支持 [`/essays`](beer/src/modules/unknown.js) 的 Home 和配套的 Brew。当前仓库的 [Home 源码](home/src/home_service/app.py) 尚未包含该接口。已有的文章仍可在本地阅读。

## 从社区版升级

两个宿主需要分别安装 Beer。旧宿主的会话和登录信息不会自动迁移。**同一份资料库、同一个 Home 只交给一端自动写入。**

1. **先备份。** 保留旧版和原库备份，在官方版先用副本试读。核对日程、素材和文章，确认搜索和编辑正常。
2. **再换库。** 停止旧工作台及其他设备的自动写入，在官方 Beer 点「更换库」，选择原目录。按需重新配置各个连接。
3. **按需接管。** 两项后台任务默认关闭，可在设置里单独开启。重复日程可独立运行。若接入 Home，先在「录音」点「取回并写入素材」，核对文件和入库回执后再开自动取回。

| 后台任务 | 授权范围 | 启用后 |
| --- | --- | --- |
| 自动推进重复日程 | 当前资料库 | 立即检查，之后每 60 秒检查一次，推进已结束且规则受支持的重复事件 |
| 自动取回录音与图文 | 当前资料库和 Home 地址 | 立即检查，之后每 30 秒检查一次，核验并写入成功后再向 Home 确认 |

[录音取回与异常恢复](beer/recording-sync.md) · [回退步骤](beer/README.md#从旧版接手与回退) · [社区版 0.1.31 下载](https://github.com/HUA1255/beer-platform/releases/tag/v0.1.31) · [旧版文档和界面](https://github.com/HUA1255/beer-platform/tree/v0.1.31)

## 开发与验证

[工作台前端](beer/client) · [业务模块](beer/src/modules) · [连接管理](beer/src/services.js) · [架构图源文件](docs/architecture.svg) · [端到端测试](beer/e2e/README.md)

使用 Node.js 22 或更新版本。从仓库根目录运行以下命令，检查源码并重新打包。

```sh
cd beer
npm ci --ignore-scripts
npm run check
npm pack --offline --ignore-scripts
```

在 `beer/` 下运行 `npm run demo` 可在浏览器预览示例资料库。React 从 cdnjs 加载，演示中的对话和远端结果使用示例数据，请勿输入真实凭据。

[0.2.0 验收范围与已知限制](docs/verification-0.2.0.md) · [MIT](LICENSE) · [编辑器第三方许可](beer/THIRD_PARTY_NOTICES.md)
