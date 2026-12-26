# GhostType

一个用于技术演示和代码录屏的 VS Code 插件。直接指定成品代码文件（或多个可运行版本），既可以现场敲键盘自然打出来，也可以通过脚本交给 Agent 自动控制录制。

## 安装

```bash
npm install
npm run package
code --install-extension ghosttype-0.1.0.vsix
```

## 用法

### 手动演示

在命令面板运行 `GhostType: Start Demo from File...`（单文件）或 `GhostType: Start Multi-Version Demo (Select Files)...`（多版本在同一文件内按 diff 演进）：

- 字母区任意按键：逐字输出（自动处理缩进）
- `Tab`：智能补全（先补全当前单词，再按补全当前行）
- `Enter`：换行并缩进 / `Backspace`：回退 / `Esc`：退出演示
- `Cmd+Alt+N`（`Ctrl+Alt+N`）：切换到下一个版本

### 脚本 / Agent 控制

插件启动后会在本地监听 HTTP 服务（端口信息保存在 `~/.ghosttype/server.json`），可直接用自带 CLI 驱动：

```bash
node bin/ghosttype-ctl.mjs run examples/demo-script.ghosttype.json
```

完整动作示例可参考 [examples/demo-script.ghosttype.json](examples/demo-script.ghosttype.json)。
