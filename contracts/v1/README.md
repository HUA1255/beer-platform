# Home 与 Beer 的托管契约 v1

本目录保存与[固定版本](../../beer/e2e/home.sha)一致的七份合成样例。独立参考测试重放配对、运行和交付，不访问真实设备。本地 HTTPS 联调（`beer/e2e/`）另行核对网关和 Beer 的实际行为。部署与迁移见 [Home 升级说明](https://github.com/HUA1255/dsh-home/blob/main/deploy/upgrade.md)。

Beer 可在本仓库独立执行第一条命令。后两条命令需按[联调说明](../../beer/e2e/README.md#固定版本的-home)准备 `BEER_E2E_HOME`。

```sh
node --test beer/test/managed-contract.test.js
node beer/e2e/check-home.mjs
(cd "${BEER_E2E_HOME:?}" && uv run --frozen python -m unittest tests.test_managed_contract -v)
```

[home 检查](https://github.com/HUA1255/dsh-home/blob/main/tests/test_managed_contract.py)按调用者重放配对、受理和交付，核对响应及状态变化。[Beer 检查](../../beer/test/managed-contract.test.js)从响应推导可执行操作、核对请求和回执，并逐项破坏正例验证拒绝行为。两方不互相导入代码。

## 读样例

`request.as` 表示传输层已验证的身份或出示的证明代号，不能由业务正文指定。所有代号仅用于比对。同一场景中的 `beer` 指已配对的应用安装，`other` 是另一应用。配对场景间重置状态，`elapsed_seconds` 是相对申请时间。上传与下载用 `bytes_utf8` 表达合成字节，便于逐字节复算长度和 SHA-256。真实上传应传流，样例不测试音频解码。

| 文件 | 调用与预期 |
|---|---|
| [nodes.json](nodes.json) | 两个节点各自的 `GET /v1/capabilities` 响应节选。home 只取本例会议模板需要且兼容、就绪的语音和摘要候选项。读图未就绪不阻断摘要。节点维护自己的完整样例，版本值不代表部署现状。 |
| [catalog.json](catalog.json) | home 同路径返回当前应用目录。Beer 可执行会议纪要，命中同身份缓存返回 304。另一应用带相同 ETag 仍得空目录。暂停后 ETag 改变，旧动作失效。 |
| [pairing.json](pairing.json) | 按 `scenarios` 引用的顺序重放 `exchanges`。核对码不能代替申请证明，普通应用不能批准，拒绝、到期、重复领取均不签发。撤销后拒绝旧凭证访问。 |
| [run.json](run.json) | 从计划、上传到提交、查询、下载和确认。每个对象是一对请求和响应。重放、冲突、受理未知和权限错误按下述分支单独验证。 |
| [history.json](history.json) | 单独获准的安装可通过 `GET /v1/history` 查看列表，再按编号查看详情和读取录音。配对本身不授予历史访问权。 |
| [operations.json](operations.json) | 视频转写和独立摘要在目录里的固定字段，去向、选项或产物不同时入口关闭。 |
| [nas.json](nas.json) | 启用归档时，转写和会议的目录与试算计划均披露 NAS 去向。上传归档失败时返回 503 和 `ARCHIVE_UNAVAILABLE`，须再次确认才能按原号重试。 |

## 兼容与恢复

- 文档类型分别为 `node.manifest` 和 `app.catalog`。协议及能力或操作主版本只认 1。互换类型、身份不符、未知主版本、缺必需字段均不得执行。拒绝访问、离线、损坏目录都暂停相应入口，不尝试旧接口或直连节点。
- 节点 `instance_id` 区分安装，`product_version` 表示产品版本。静态声明变化递增 `revision`，单项 `ready` 变化不递增。节点就绪仍需管理员批准，已配对设备即可使用。目录缓存按 home 实例及调用者隔离，操作按 `offer_revision` 固定本次范围。
- `plan` 只送元数据。披露、目标和版本核对并获批后才允许 `upload`，上传和 `submit` 分别有稳定请求号。按调用者和请求号查重，同意图返回原运行，改参数报 409 `REQUEST_CONFLICT`。断线或受理未知先用 `lookup` 核对。明确未受理且可重试的 `busy` 可退避，`expired` 须重新试算。跨应用查询无记录，按运行、结果和产物编号越权访问均被拒绝。
- `progress` 成功后取 `result`。本例额外承诺保留原件，文字稿、纪要、原件均须完整。可选字幕缺失列在 `missing`。缺原件、校验值不符、来源错误或旧清单缺版本均不生成回执。
- `deliveries` 假设原目标之外另经授权向 archive 再交付一次。两个目标各有交付编号，各自确认。回执绑定交付编号、目标和清单版本，重复请求返回同一回执。旧 `/stored` 不能确认新任务。测试将本地写入与复读成功作为发出回执的前提。两个目标都确认且另有可靠副本后，才具备释放当前副本的必要条件，实际清理仍受保留策略约束。

## 请求编号的归属

Home 按已验证的设备和应用识别请求。上传与运行使用各自的稳定编号。通过 `GET /v1/runs?request_id=…` 只能核对本安装自己的运行。旧链接提交表仅保留历史数据，托管查询与写入不使用它。

旧业务接口已从本版移除。详情和录音只能通过已配对设备的当前会话读取。更换安装后需重新配对。历史访问、原件归档和交付确认互相独立，归档成功不代表已写入 Beer 资料库。
