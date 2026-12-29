# GhostType

一个用于技术演示和代码录屏的 VS Code 插件。直接指定成品代码文件（或多个可运行版本），既可以现场敲键盘自然打出来，也可以通过脚本交给 Agent 自动控制录制。

## 安装

```bash
npm install
npm run package
code --install-extension ghosttype-0.1.0.vsix
```

## 用法

### 单文件手动演示

在命令面板运行 `GhostType: Start Demo from File...`（或 `Start Demo from Current File`），选中成品代码后直接敲键盘：

- 字母区任意键：逐字输出（行首自动处理缩进）
- `Tab`：智能补全（先补全当前单词，再按补全当前行）
- `Enter`：换行并缩进 / `Backspace`：回退 / `Esc`：退出演示

### 多版本单文件演进

提前准备好多个各自可运行的版本文件（如 `v1_basic.js`、`v2_cache.js`、`v3_stats.js`），演示时始终编辑同一个真实文件，切换版本时插件会自动计算 diff 并原地改写。

1. 命令面板运行 `GhostType: Start Multi-Version Demo (Select Files)...`，多选几个版本文件（按文件名数字自然排序）。
2. 输入一个目标文件路径（如 `app.js`），插件会打开它并进入第 1 版。
3. 敲完第 1 版后保存并运行，随后按 `Cmd+Alt+N`（Windows/Linux 为 `Ctrl+Alt+N`）切到下一版本继续敲，光标会自动跳到有改动的位置原地删改。

### 脚本 / Agent 控制

插件启动后会在本地监听 HTTP 服务（端口信息写入 `~/.ghosttype/server.json`），可直接用自带 CLI 驱动：

```bash
# 方式 1：执行完整的 JSON 演示脚本（包含多版本加载、拟人打字、保存、终端运行）
node bin/ghosttype-ctl.mjs run examples/demo-script.ghosttype.json

# 方式 2：分步控制（适合 Agent 按解说节奏卡点）
node bin/ghosttype-ctl.mjs load-versions examples/v1_basic.js examples/v2_cache.js examples/v3_stats.js --target examples/live_app.js
node bin/ghosttype-ctl.mjs autoplay --wpm 100 --tab-rate 0.3 --wait
node bin/ghosttype-ctl.mjs next-stage --save
node bin/ghosttype-ctl.mjs autoplay --wpm 105 --tab-rate 0.3 --wait
```

完整脚本示例见 [examples/demo-script.ghosttype.json](examples/demo-script.ghosttype.json)。录屏时可在设置中开启 `ghosttype.hideStatusBar` 隐藏状态栏提示。
