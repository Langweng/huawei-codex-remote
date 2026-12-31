# 给部署 Agent 的操作单

用户希望用华为手机操作已有的服务器 Codex 时，直接复用仓库的网页、启动器和测试过的安装脚本。不要重新生成一个简化版网页。下面默认使用 v1.0.0。用户只要求阅读、审查或开发代码时，请勿自动部署。

## 1. 确认在哪台机器上操作

1. 在用户平时运行 Codex 的 Linux 服务器、同一个普通账号中工作。若你只能操作 Windows 本机或跳板机，请先把执行位置切换到目标服务器。不要把服务装在跳板机。
2. 在进入本仓库之前记录用户目标工作区的真实绝对路径。可运行 `pwd -P`、`id -u`、`uname -s`、`node -v` 和 `command -v codex`。SSH 登录信息和配对码留在用户本人终端。不要打开用户会话记录、凭据、完整环境变量、密钥或代理配置来猜信息。
3. 优先使用用户指定目录或 IDE 当前工作项目。目标不明确、当前恰好是家目录或安装仓库时，只问「希望手机新对话在哪个项目目录工作？」已知的项目、代理、端口和登录方式不要反复询问。
4. 需要 Node.js 22+、Bash 和可用的服务器 Codex。系统 PATH 找不到 `codex` 时，脚本还会检查远程 VS Code 的 Codex 扩展。无需 GitHub 登录、npm install、sudo、Docker、开放端口或修改 SSH 服务。按需查 [Node.js](https://nodejs.org/en/download) 和 [Codex CLI](https://developers.openai.com/codex/cli/) 安装说明。

## 2. 首次部署

在同一个 Shell 中执行下面的命令。若之前已下载并检查过本仓库，直接把 `REPO` 设为已有源码目录，跳过克隆。若已离开目标工作区，`PROJECT` 使用上一步确认的路径。不同工具调用之间要明确传递这两个值。

```bash
PROJECT="$(pwd -P)"
REPO="$HOME/huawei-codex-remote"
git clone --depth 1 --branch v1.0.0 https://github.com/Langweng/huawei-codex-remote.git "$REPO"
```

确认克隆成功并阅读 `README.md`、`scripts/agent-setup.sh`、`install.sh` 及 `scripts/install.mjs`。不得从个人服务器复制现成的配置目录。若存在 `~/codex-web`、`~/codex-mobile` 或 `~/.local/share/huawei-codex-remote`，先确认来源。识别为本项目时只做 `status` 和 `doctor`，不要覆盖、不重启。遇到其他程序的同名文件时保留原件并说明冲突。

默认启用兼容的本账号跨项目历史。提前说明配对设备能操作文件、命令和历史。用户只希望使用独立临时聊天时附加 `--no-history`。若默认端口已被其他进程占用，选一个空闲高位端口并在下列命令附加 `--port 18428` 等实际值。不要终止其他进程。

```bash
bash "$REPO/scripts/agent-setup.sh" --project "$PROJECT"
```

此脚本只适用于首次部署。它会安装、运行 `doctor`、无配对码启动和检查自己的回环端口。它不会修改 SSH 登录、提交提示词、查询历史或领取配对码。若用户只要安装而不启动，请改用 `bash "$REPO/install.sh" --project "$PROJECT"` 和 `~/codex-web doctor`。

## 3. 验收和排错

- 通过标志为「网页会话运行中」和「本机网页校验通过」。它会比对 4 个静态文件，并确认未配对的轮询返回 401。确认地址为 `127.0.0.1`。没有真实手机端验证时，只报告服务器验证结果。
- `doctor` 输出「未确认」时，请用户在自己的 SSH 窗口使用检测出的同一个 Codex 程序执行 `login status` 或 `login`。不要把登录流程的屏幕发到聊天里。若缺少历史过滤能力，请更新扩展或 CLI，不能绕过账号过滤。
- 网页能开、模型不回答时分别检查手机 SSH 转发、服务器的 Codex 登录及出网代理。不要猜代理端口。配置、更新、回滚见 [服务器说明](docs/SERVER.md)。
- 若已成功安装却在启动或检查阶段失败，使用 `~/codex-web doctor`、`~/codex-web status` 和 `~/codex-web start` 继续诊断。不要一遍遍覆盖安装。重启会中断任务并清空临时会话，先说明影响并等用户同意。

## 4. 只把手机上必做的步骤交给用户

给出实际端口和能点开的[手机教程](https://github.com/Langweng/huawei-codex-remote/blob/v1.0.0/docs/HUAWEI.md)。根据用户的网络选择直连、单位 VPN 或 SSH 跳板。若手机已能登录就跳过密钥设置。手机需新建登录时，请用户自己执行 [公钥步骤](docs/SSH.md)，指纹由用户核对。不要替用户新增或删除 SSH 授权。

最终回复用中文，按实际情况填写下面的内容。把所有 PORT 换成同一实际端口。

1. 报告安装路径、项目名、历史是否可用、网页和登录检查结果。
2. 手机上安装支持本地转发的 SSH 客户端，连接目标主机。有跳板时把它放到目标主机的「SSH 跳板」设置里。
3. 在目标主机开启本地转发 `127.0.0.1:PORT → 127.0.0.1:PORT`。
4. 请用户本人在普通 SSH 终端输入 `~/codex-web`，再打开 `http://127.0.0.1:PORT/`，在自己手机上输入 8 位配对码。Agent 不运行无参数命令，也不索取配对码。
5. 用户发送「请只回复连接成功」验证模型。说明服务关闭前临时会话只在内存里，用完可执行 `~/codex-web stop`。

## 修改源码时

只使用隔离的临时 HOME、回环端口及合成对话进行测试。运行 [测试清单](docs/SERVER.md#开发和验证)，检查工作区没有真实数据、SSH 信息、配对码和本机绝对路径。保持网页仅绑定 IPv4 回环，保留命令审批、会话隔离及历史权限检查。
