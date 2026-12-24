# SG Harness

面向 Windows x64 的本地 AI 编程工作台。选择一个项目，在同一段会话里委派实现、检查文件差异、复核测试结果。

[下载安装包](https://github.com/shanggyx/SG-Harness/releases/latest) · [版本记录](desktop/releases.js)

## 快速开始

1. 在 Releases 下载完整包 SG-Harness-Full-版本号-x64.exe，安装到当前用户目录。可选择开始菜单、桌面快捷方式和登录启动。
2. 创建本机账户，或使用现有 Harness 账户。打开项目，在「设置 → 模型与连接」中配置 OpenAI 兼容 API、本地推理服务，或使用本机已安装、已登录的客户端。安装包不提供模型、API 额度或第三方账户。
3. 发送任务前核对项目和权限。Agent Router 支持按任务选择执行端，也可以指定实施及复核模型。第三方客户端受各自的登录、权限和工具限制。
4. 展开「执行过程」查看执行端公开的工具、命令、退出码、输出和文件差异。未上报的动作、历史中缺失的快照或二进制文件无法还原。
5. 「设置 → 上下文」可搜索原文、固定重要轮次或排除内容。用量统计按执行端回报的输入、输出及缓存计算。

消息右侧的「复制」会复制消息原文。「分支到新聊天」从当前消息截断会话，并新建独立聊天。选中用户消息时，该轮的旧回答不会传给新聊天。分支共用项目文件，不会还原磁盘文件或切换 Git 分支。

### Markdown 写作

直接输入或粘贴 Markdown 即可，发送时保留源文本。点击回形针旁的 **MD** 或在输入框中按 **Ctrl + Shift + M**，可展开编辑工具栏和实时预览。选中文字后可用 Ctrl + B 加粗、Ctrl + I 斜体、Ctrl + E 行内代码、Ctrl + K 插入链接。展开编辑时 Enter 换行，Ctrl + Enter 发送。收起后恢复设置中的发送键。

预览在本机完成，不会执行 HTML 或加载远程图片。需要模型读取图片时请使用附件。以斜杠开头的本地命令保持纯文本显示。

### 整理会话

左栏可切换「会话」与「项目」。悬停到会话后点「…」或右键，可置顶会话、置顶所在项目或删除会话。置顶只增加入口，所有入口共用同一份内容。若只想移出置顶区，请选择取消置顶。删除会话须二次确认，确认后永久移除该聊天及其上下文，保留项目文件、独立分支、附件及用量记录。

在同组内拖动会话或聚焦后按 Alt + ↑ / ↓ 进行排序。拖动不改变项目归属。点击视图旁的排序按钮可恢复最近优先。视图、置顶、折叠和自定义顺序按本机账户保存。

## 数据及更新

- 已有用户继续使用原存储位置和账户。新用户优先使用 F 盘的 Software/UserData/Harness，未检测到 F 盘时使用当前用户的 LocalAppData/SG Harness Data。可在设置中选择其他存储位置。
- 会话和账户数据在本机加密保存。项目、任务板和项目内的 .harness 目录包含普通文件，避免提交私密数据。选择远程模型时，当前任务、允许带入的上下文和所选附件可发送到该服务。切换模型前请核对供应商。
- 直接输入「打开某某文件夹」会在本机限定范围内搜索，重名时显示候选。仅搜索可用 /finddir，直接打开可用 /open 加完整路径。
- 安装版登录后默认自动检查 GitHub Releases，成功后每 12 小时再查，失败后约 30 分钟重试。「设置 → 更新日志」可手动检查或关闭自动检查。选择安装时，主进程核验 Ed25519 签名清单及安装包长度和 SHA-256，退出后原地更新并重启。从 v3.8.6 开始提供两种安装包。安装程序没有 Windows Authenticode 证书。
- **Setup** 供已安装的兼容版本增量升级，复用 Electron、Python、依赖和模型资源，替换应用层。保留的启动器文件属性可能显示原版号，当前版本以应用内版本及 Windows 已安装应用为准。
- **Full** 用于首次安装或修复环境。v3.8.5 通过原有更新入口领取 Setup，若校验未通过，请从 Release 下载 Full 原地安装。v3.8.6 起检查到运行时不匹配会选择 Full。
- 内置 Python 用于工作台服务。项目依赖、编译器、浏览器和第三方 CLI 按项目另行准备。请在可信项目中运行命令。

## 本地开发

Windows x64，Node.js 24、Python 3.14。使用 PowerShell 执行以下命令。

    npm ci
    python -m pip install -r requirements.txt
    $env:HARNESS_PYTHON = (Get-Command python).Source
    npm start

可选配置见 .env.template。请勿将真实密钥提交至 Git。使用以下命令执行本地测试。

    npm test
    python -B -m unittest discover -s tests
    npm run smoke

## 构建 Windows 安装版

安装 Inno Setup 7 并提供中文语言文件，将 ISCC_PATH 指向编译器。在干净的构建目录中运行以下命令。

    python runtime.py
    npm run installer

runtime.py 校验官方 CPython 嵌入包、锁定的依赖及分词数据。发布者私钥由 Windows DPAPI 保护并单独保存，不在仓库内。正式版安装包只能由对应发布者构建。如需个人构建，可用 npm run build 生成本地目录。独立分发的 fork 请改用自己的仓库、应用标识、数据目录和发布公钥，避免与官方通道冲突。

提交版本时同步 package.json、package-lock.json、desktop/index.html 和 desktop/releases.js。将同一版本的 Setup、Full、latest.json 和 SHA256SUMS.txt 放在 v版本号 对应的 GitHub Release 中。第三方组件的许可证见 desktop/vendor、依赖包及运行时目录。
