# 服务器部署和维护

第一次使用请从 [README](../README.md) 开始。本文命令假定你用同一个 Linux 普通用户，将仓库放在 `~/huawei-codex-remote`。网页需要 Node.js 22+。手机无需安装 Node.js 或 Codex。

## 安装器做了哪些事

`bash install.sh --project "$PROJECT"` 先检查项目、可执行文件和 Codex 的本机协议，在用户家目录里创建以下内容。安装程序不接触项目代码、SSH 授权、账号凭据或系统服务。

| 位置 | 用途 |
| --- | --- |
| `~/codex-web` | 网页服务、检查及用户本人取码 |
| `~/codex-mobile` | 可选的 tmux 终端 |
| `~/.local/share/huawei-codex-remote/` | 仅当前 Linux 用户可访问的应用副本、配置和本机控制套接字 |

安装器不覆盖其他程序的同名入口。默认不启动网页。`scripts/agent-setup.sh` 在安装后继续启动并验证本机页面，适合首次部署。当前版本使用 Linux 用户的家目录和登录环境，不能用 root 或 sudo。不会添加开机启动。主机重启、会话管理器回收后台进程或闲置超时后，用户可再次运行 `~/codex-web`。

## 选择工作目录和 Codex

在准备工作的项目目录执行 `PROJECT="$(pwd -P)"`，再从下面选一条安装命令。安装选项可以组合。

```bash
# 默认选择远程 VS Code 的扩展或 PATH 下的 Codex
bash ~/huawei-codex-remote/install.sh --project "$PROJECT"

# 仅使用临时聊天，同时改用其他端口
bash ~/huawei-codex-remote/install.sh --project "$PROJECT" --no-history --port 18428

# 使用当前 PATH 中明确选定的 CLI
bash ~/huawei-codex-remote/install.sh --project "$PROJECT" --codex "$(command -v codex)"
```

`~/codex-web doctor` 显示实际选择的程序和版本。自动检测按远程 VS Code 扩展、Insiders 扩展、PATH 的顺序查找，优先选择支持账号过滤和指定对话查询的版本。探测用临时目录生成 [Codex App Server](https://developers.openai.com/codex/app-server/) 协议文件，无需读取对话。旧版本支持聊天但缺少账号隔离接口时，历史功能会关闭。遇到找不到兼容程序的提示，请更新服务器端扩展或 CLI。

如果服务器已有多个账号或环境，请先在与启动服务相同的 Shell 中用 `doctor` 输出的程序执行 `login status`。没有登录就由本人执行 `login`。本工具支持默认 Codex 登录目录以及启动时已有的 `CODEX_HOME`。不会把任意环境变量传递给工作进程。依赖自定义提供方密钥或非标准配置的环境，需要自行核对兼容性。不要将密码或 API 密钥写入安装参数、源码或 Git。

## 网络和代理

这里有两条独立链路。先分别定位故障。

1. **手机到目标服务器**走 SSH。能登录 SSH 但网页不通时，先检查 `~/codex-web status` 和手机本地转发。同一设备同一端口只能绑定一次。两个端口保持一致，Host 和 Origin 必须对应 `http://127.0.0.1:端口`。不要改成 localhost、其他 IP 或 HTTPS。电脑可用 [OpenSSH 同等转发](SSH.md#电脑上的-openssh-测试) 交叉验证。
2. **目标服务器到模型服务**沿用启动时的网络。若服务器平时只有通过电脑上的代理才能用 Codex，手机 SSH 转发不会自动提供这条代理链路。电脑离线时，要让管理员提供合规的独立出网方式。

默认继承常用的大小写 HTTP、HTTPS、ALL 和 NO_PROXY 环境变量。也可以在安装时传 `--proxy http://127.0.0.1:端口`，指向服务器上已有且允许使用的本地 HTTP 代理。请填真实数字，不要使用网页端口，不接受含口令的 URL。`--no-proxy` 只移除安装时的指定值，启动进程仍能继承终端环境。代理变化需要重启服务。

## 日常使用

- 用户运行 `~/codex-web`，在自己手机上输入一次性配对码。`~/codex-web start` 仅启动，不生成配对码。`~/codex-web status` 通过私有控制套接字检查本机进程。
- 新建对话的工作目录是安装时指定的项目。选择「历史」后可查看、搜索并继续相同账号的已保存对话。原会话工作目录必须存在且在当前家目录或指定项目内，才能续写。共享同一目录的分支仍会改到同一份文件。
- 旧会话在运行时只能查看。若提示占用，先在原客户端结束任务并关闭对应会话，或在原 CLI 使用 `/exit`，再点「刷新」。也可选择「新建分支」。仅断开 SSH 通常无法释放会话。
- 历史展示用户文字和助手回复，不含完整终端、上传附件或全部工具调用。图表可让助手保存到安装项目内，再用 Markdown 图片引用。隐藏文件、外链和越界路径不予加载。公式支持行内、独立行、表格和数学代码块。
- 工具式提问可以选项作答或自己填写。普通文字不会自动生成选项。断线回来先核对消息再重试。未提交草稿仅在当前页面里，刷新会丢失。
- 可选终端模式需要可用的 tmux，执行 `~/codex-mobile`。按 Ctrl+B，松开后按 D 可暂时离开。再次执行同一命令接回。用 `tmux -L huawei-codex ls` 查看本工具的终端服务。网页、tmux 和已保存历史各自有独立生命周期。

## 更新或卸载

先保存网页临时对话里需要的内容，等待网页任务完成。若用共享家目录登录多台服务器，请先在各主机确认没有本工具的运行实例。停服不会撤销已经执行的命令。

```bash
~/codex-web status
~/codex-web stop
cd "$HOME/huawei-codex-remote"
# 已通过 Git 克隆时，先抓取并查看发布标签，选择准备使用的版本
git fetch --tags
git tag --list
git switch --detach v1.0.0
bash install.sh --update
~/codex-web doctor
~/codex-web
```

ZIP 用户可以将新版本解压到另一目录，在新源码目录中运行 `bash install.sh --update`。更新保留原设置。可附加 `--project "/新的项目目录"`、`--port 18428`、`--history`、`--no-history`、`--codex /绝对路径`、`--auto-codex`、`--proxy` 或 `--no-proxy`。回退时选兼容的旧标签后执行相同步骤。更换 Node 安装位置时需用新 Node 重新运行更新，刷新入口脚本。

确定卸载时，确认网页任务已结束，并自行退出可选 tmux 里的 Codex。然后执行以下两条命令。

```bash
~/codex-web stop
bash ~/huawei-codex-remote/install.sh --uninstall
```

卸载保留下载的源码、工作项目、SSH 密钥、Codex 登录和历史。若要撤销手机 SSH 登录，请另读[撤销说明](SSH.md)。安装器发现未识别文件或控制套接字会停止，不会递归清空整个安装目录。进程异常退出遗留套接字时，先核对对应主机和端口，再在原主机尝试正常启动、停止。

## 开发和验证

在仓库根目录执行。自动测试使用临时 HOME、模拟模型或合成数据。集成测试的 `CLI` 应指向一个可信、可正常运行的 Codex 可执行文件。仅装远程 VS Code 扩展时，使用 `doctor` 显示的绝对路径。

```bash
node --test web/*.test.mjs
bash tests/phone-key.sh
CLI="$(command -v codex)"
node tests/install.mjs "$CLI"
node web/question-protocol-check.mjs "$CLI"
```

支持异步问题的模型还可作为最后一条命令的第二个参数，验证当前任务补充和下一轮续答。提供方由本机模拟，测试不发送用户对话。可选浏览器测试需要支持 DevTools 的 Chrome 或 Chromium。找不到浏览器时设置 `CHROME_BIN` 为其绝对路径。

```bash
node web/math-check.mjs
node web/question-check.mjs
node web/reconnect-check.mjs
node web/demo-check.mjs
```

只有 `node web/demo-check.mjs --write` 会更新文档中的两张模拟预览。公式组件已随仓库发布，无需联网安装。维护者可用 `node web/bundle-math.mjs /path/to/node_modules/katex` 从指定的 KaTeX 包重建本地资源，并核对第三方许可。
