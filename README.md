# 华为手机远程使用 Codex

在手机浏览器里用中文操作 Linux 服务器上的 Codex。手机用 SSH 建立本地转发，服务器运行聊天网页。无需 Google Play、ChatGPT App 或公网网页端口。

<p align="center">
  <a href="docs/posters/01-connect.png"><img src="docs/posters/thumbs/01-connect.jpg" width="19%" alt="01 配对连接，用中文查询 GPU 和显存"></a>
  <a href="docs/posters/02-history.png"><img src="docs/posters/thumbs/02-history.jpg" width="19%" alt="02 搜索并接续 VS Code 和终端对话"></a>
  <a href="docs/posters/03-analysis.png"><img src="docs/posters/thumbs/03-analysis.jpg" width="19%" alt="03 放大训练曲线，查看表格和公式"></a>
  <a href="docs/posters/04-decisions.png"><img src="docs/posters/thumbs/04-decisions.jpg" width="19%" alt="04 点选或填写答案，单独审批命令"></a>
  <a href="docs/posters/05-reconnect.png"><img src="docs/posters/thumbs/05-reconnect.jpg" width="19%" alt="05 断线后保留草稿，重连同步进度"></a>
</p>

**[逐张浏览 5 张功能海报](docs/posters/README.md)** · 点击上方缩略图查看高清原图 · [聊天截图](docs/assets/chat.png) · [提问卡片](docs/assets/question.png)

*界面截图来自本项目网页，使用模拟数据。项目独立维护，与华为、OpenAI、MangoSSH 无隶属关系。*

**有服务器上的 Agent？复制下面这段。** 手动安装请看[三步连接](#三步连接)。已装好服务就直接看[华为手机操作图文与故障排查](docs/HUAWEI.md)。

## 交给 Agent

在平时使用 Codex 的**服务器项目目录**里打开 Agent，发送整段文字。

```text
请帮我安装 https://github.com/Langweng/huawei-codex-remote 的 v1.0.0。
先记下我现在的项目目录，下载该标签到独立目录，阅读 AGENTS.md 和 README.md 并检查脚本。
请用当前普通用户执行首次部署、环境诊断和本地连通性测试。新对话使用我原来的项目目录。
启用兼容版本的历史功能。不要重写已有安装，不要重启已有服务，不要开放公网端口。
不要读取 SSH 私钥、登录凭据、聊天或配对码，不要修改 SSH 授权。
完成后按我的手机系统和网络给出 MangoSSH 填写清单，指导我本人配对。
```

[Agent 部署手册](AGENTS.md)写明了每一步的命令、成功标志和遇到冲突时的处理方式。请只在自己的 Linux 账号上部署。配对设备可以让 Codex 读写文件、执行命令，并在启用历史时访问这个 Codex 账号在服务器上的其他项目对话。

## 三步连接

### 1. 在目标服务器安装

需要 Linux 普通账号、Bash、[Node.js 22 或更新版本](https://nodejs.org/en/download)、可用且已登录的 [Codex CLI](https://developers.openai.com/codex/cli/) 或远程 VS Code 的 Codex 扩展。先确认服务器能用 Codex。项目自带网页、公式库及字体，安装不运行 npm，不用 sudo。

在电脑已经登录的**目标服务器普通终端**里，先进入准备让 Codex 工作的项目目录。确认 `pwd` 显示的是具体项目，随后复制执行。

```bash
PROJECT="$(pwd -P)"
git clone --depth 1 --branch v1.0.0 https://github.com/Langweng/huawei-codex-remote.git "$HOME/huawei-codex-remote"
bash "$HOME/huawei-codex-remote/scripts/agent-setup.sh" --project "$PROJECT"
```

看到「本机网页校验通过」后检查输出中的「登录」和「历史」。服务就绪只证明网页可以访问。若提示未登录，请用诊断输出中同一个 Codex 程序登录。已有安装请用[更新说明](docs/SERVER.md#更新或卸载)，不要重复克隆。

- 无法从服务器访问 GitHub 时，可在电脑下载 [v1.0.0 ZIP](https://github.com/Langweng/huawei-codex-remote/archive/refs/tags/v1.0.0.zip)，将解压后的项目文件夹上传为 `~/huawei-codex-remote`，再在工作项目里执行上面第 1、3 行。
- 只要临时聊天，请在安装命令末尾加 `--no-history`。`--project` 设定新对话目录和可预览图片的范围，**不会把历史限制在这个目录**。
- 终端模式另需 tmux。网页模式不依赖 tmux。

### 2. 在华为手机启动本地转发

手机能装安卓应用时，可从 [F-Droid](https://f-droid.org/packages/website.sung.mangossh/) 或 [MangoSSH 官方发布页](https://github.com/sunging/MangoSSH/releases/latest) 安装。HarmonyOS NEXT 用户请先读[系统兼容说明](docs/HUAWEI.md#1-先看手机系统和服务器)，需要能做 SSH 本地端口转发并与浏览器互通的客户端。

按[华为手机逐步教程](docs/HUAWEI.md)连接目标服务器。已能登录就跳过密钥设置。校外先接单位 VPN，或在**目标主机**里指定获准使用的 SSH 跳板机。只登录跳板机无法直接访问目标机的网页。

在 MangoSSH 底部点「转发 → 新建转发」，选择目标服务器，保存并启动。

| 设置 | 值 |
| --- | --- |
| 转发类型 | 本地 Local |
| 手机端监听 | `127.0.0.1`，端口 `18427` |
| 服务器侧目标 | `127.0.0.1`，端口 `18427` |

两个地址保持不变。若安装时用了 `--port`，两个端口和浏览器网址都要一起改。不要把网页开放到局域网或公网。

### 3. 自己配对，开始对话

在目标服务器的普通 SSH 终端**亲自运行**下面这条命令。只有这一步需要看到配对码。

```bash
~/codex-web
```

保持手机转发运行，在手机浏览器地址栏输入 `http://127.0.0.1:18427/`。输入终端显示的 8 位一次性配对码，10 分钟内有效。不要把码发给 Agent 或写进网址。

输入「请只回复连接成功」验证模型，再试首页的「试试选择题」。选择题示例会先填入输入框，点发送才会提交。

## 这个版本包含什么

| 功能 | 使用方法 |
| --- | --- |
| 中文聊天、模型与推理档位 | 页头可展开说明。新对话显示项目默认值，进入对话后显示会话设置。历史显示最近记录的档位，无法还原每次请求的计算量。 |
| 历史与续聊 | 搜索服务器上当前账号的 VS Code 和 CLI 对话。发送会续写原对话。原客户端仍占用时，先结束原会话或按提示新建分支。旧 CLI 无法按账号过滤时自动关闭历史。 |
| 提问与审批 | 交互式问题支持点选、中文手填、多题一起提交。普通文字列表保持原样。操作审批需要另外确认。 |
| 公式、表格、图表 | 本地 KaTeX、宽表横向滑动、项目图片放大与拖动。让 Codex 用 Markdown 引用本项目内的 PNG、JPEG、GIF、WebP，单张不超过 16 MiB。 |
| 断线恢复 | 页面自动重连，保留同一页面的草稿，不自动重发命令。SSH 中断时先恢复手机转发，核对最新消息。 |
| 可选终端 | 用 `~/codex-mobile` 启动或接回独立 tmux 会话。网页和终端各自运行。 |

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `~/codex-web doctor` | 检查版本、登录、项目、历史能力、端口和服务状态 |
| `~/codex-web start` | 只启动，无配对码 |
| `~/codex-web status` | 查看是否运行 |
| `~/codex-web` | 按需启动，领取一次性配对码 |
| `~/codex-web stop` | 停止网页，丢弃临时对话和配对，保留已保存历史 |

完全闲置约 8 小时后服务自动停止。使用已有网页时，保持手机转发运行即可。只要服务器能独立访问 Codex，电脑可以关机。若服务器依赖电脑提供的代理，仍需保持那条代理链路。

## 更多说明

- [华为手机、MangoSSH、后台保活和断线恢复](docs/HUAWEI.md)
- [手机专用密钥、核对指纹、跳板机和撤销权限](docs/SSH.md)
- [服务器配置、端口冲突、代理、升级卸载和测试](docs/SERVER.md)
- [安全与隐私边界](SECURITY.md) · [给 Agent 的部署指令](AGENTS.md)

本项目使用 [MIT 许可](LICENSE)。随附的 [KaTeX](https://github.com/KaTeX/KaTeX) 在 [rich.js](web/rich.js) 中保留 MIT 声明，内嵌字体按 [SIL OFL 1.1](web/LICENSE-FONTS.txt) 分发。
