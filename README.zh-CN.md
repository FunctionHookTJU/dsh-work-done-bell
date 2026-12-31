# dsh-work-done-bell

[English](README.md) | **简体中文**

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：
当一次会话**真正把所有活干完**时，播放一段**完成提示音**，并弹出一条**完成通知**
写明完成的工作区和会话。Windows 上这条通知是系统原生通知（可在设置里开关），其他
系统仍是 DSH 内右下角 toast；点击任意一种通知都会打开对应会话。提示音默认是
Windows 系统 `Asterisk` 音效，也可以把 `soundPath` 指向自定义音频文件；还可以选择在
DSH 位于前台时跳过提示音（默认关闭，不启用时照常播放）。右下角还有一个常驻开关可以
同时关掉两者，这些偏好写进当前 profile 的 Cordis patch，所以重启后依然有效。这一版
面向 DSH 0.4.0-rc.1 及更新的 0.4.x 版本。

## 为什么 "idle" 不等于 "干完了"

`agent/status -> idle` 只说明 agent 的驱动手上没有排到事情。活经常比它活得久：

- `run_in_background` 启动的后台作业还在跑，等它落地会**再开一轮**；
- 被委派出去的子代理还在跑，而它的父代理已经 idle 了。

所以对着裸的 `idle` 直接响铃，一个任务会响两三次。本插件等的是**彻底静默**：
`idle` *且* 该会话名下没有处于 `running`/`stopping` 的作业 *且* 它的运行时树里
没有在跑的子代理（`subagents.rootOf`）。这个等待有 90 秒的截止时间兜底，长构建吞不掉
这声提示；一旦在截止时间响过，同一轮里随后那次真正的静默就不再出声。

## 各种结束原因对应什么声音

原因取自持久化的会话日志（`turn/end`），不是猜出来的：

| `turn/end` 原因 | 声音 | Toast |
| --- | --- | --- |
| `completed` | `Asterisk`（默认系统音效）或 `soundPath` 文件 | 有 |
| `blocked`（某个插件驳回了这一步） | `Asterisk` 或 `soundPath` 文件 | 有 |
| `max-tokens`（撞到输出上限） | `Asterisk` 或 `soundPath` 文件 | 有 |
| `error` | `Hand`（严重错误音） | 有 |
| `aborted` —— 包括你自己按的 Esc/停止 | 静音 | 无 |
| `interrupted`（崩溃后遗留的孤儿轮次） | 静音 | 无 |

默认情况下正常完成会播放系统 `Asterisk` 音效。把 `Config.soundPath` 设为本地
`.mp3` 或 `.wav` 文件的绝对路径即可换成自定义铃声；留空（默认值）仍使用系统音效。
文件不存在或格式不支持时会退回系统音效，原因记录在 `lastError` 里。音量滑块只对
自定义铃声生效；系统音效跟随系统音量。出错轮次始终使用 `Hand`。

2.5 秒内同时完成的会话会合并成一声，所以五个会话一起结束不会叠出五个播放器。

## 安装

安装已发布的包，然后重启 DSH：

```sh
dsh plugin --profile desktop add dsh-work-done-bell
```

包的清单声明了 `dsh.bundle` 时，`dsh plugin add` 会自己把 profile 的
`dsh.profile.bundles` 列表对上，组合里其它地方不用改。如果要从源码检出安装，
先克隆仓库，再传一个 `file:` 路径：

```sh
git clone https://github.com/FunctionHookTJU/dsh-work-done-bell
dsh plugin --profile desktop add file:/absolute/path/to/dsh-work-done-bell
```

> **用 `file:` 或 npm，别用 `link:`。** 插件是靠从自己所在目录向上走进 profile 的
> `node_modules` 才解析到 `@deepseek-ai/schemastery` 的。`link:` 安装会把真实
> 路径留在 profile 之外，于是 import 在加载时直接失败。

## 卸载

```sh
dsh plugin --profile desktop remove dsh-work-done-bell
```

把它从 `dsh.profile.bundles` 里去掉（`dsh plugin remove` 也会顺带对上这份列表），
然后重启。插件没了之后，profile 的 `cordis.patch.yml` 里留下的 `work-done-bell`
那一行就只是躺着不起作用，可以手动删掉。

## 右下角那个开关与声音

右下角常驻可见：*完成提示已开 / 完成提示已关*。它通过 `configEditor` 写这一行自己
`Config` 的 `enabled` 字段，两半都读它 —— 宿主那一半停掉声音，浏览器那一半停掉
toast。值落在当前 profile 的 `cordis.patch.yml`，所以重启后依然有效。

在 `dsh-work-done-bell` 的 **Plugins** 页面 **Settings** 标签下，
**完成提示音** 输入框设置铃声，**试听** 按钮试听。留空保存即使用 Windows 系统
`Asterisk` 音效；填入本地 `.mp3` 或 `.wav` 文件的绝对路径并保存即可使用自定义铃声
（**用系统默认** 会清空它）。**完成提示音音量** 滑块写入 `volume`（0-100，默认
100），只对自定义铃声生效；两个值都经 `configEditor` 持久化。`试听` 按当前值播放，
不影响会话状态。

完成通知还可以使用 Windows 系统原生通知。Windows 上由浏览器/Electron 的
`Notification` API 弹出系统 toast，点击它会打开完成的那次会话。设置页的
**Windows 系统通知** 复选框写入 `windowsNotification`（默认 `true`），下一次轮询
生效。关闭该选项、使用其他系统，或没有通知权限时，都会退回 DSH 内右下角 toast。
系统通知本身静音，所以配置的提示音仍是唯一的声音。

完成提示音还可以在 DSH 位于前台时保持安静。设置页的
**DSH 在前台时不播放提示音** 复选框写入 `muteWhenForeground`（默认 `false`），
下一次轮询生效。开启后，只要有 DSH 页面同时处于可见和聚焦状态，完成任务时只跳过
提示音；完成事件和对应的 toast 或系统通知仍会送达。切到别的窗口或最小化 DSH 后，
提示音会恢复。这个选项默认关闭，不开启时一直照常播放。页面会随 state 轮询上报焦点
状态，并在 focus、blur、pageshow 和 visibilitychange 时立即上报；一次上报 5 秒后
过期，所以关掉的页面不会永久静音。

`Config.enabled`、`Config.volume`、`Config.soundPath`、
`Config.windowsNotification` 和 `Config.muteWhenForeground` 声明为
`volatile()`，需要 `@deepseek-ai/schemastery` 3.18.4；在更老的解析器上这些字段照样
能存、照样生效，只是要多付一次整行重挂的代价。

## 自省（Introspection）

故意没有面向模型的工具：这个 profile 里没有 `@deepseek-ai/dsh-tools`，而插件只能
import profile 本身已经带的包（ESM 解析不看 `NODE_PATH`）。同样的信息改由 state
路由承载：

```sh
curl "http://127.0.0.1:3080/dsh-work-done-bell/state?verbose=1"
```

它返回被跟踪的状态、每个会话最后一次 `turn/end` 的原因、还开着的静默观察周期及其
截止时间、上一次响铃的退出码，以及插件吞掉的任何错误。不带 `?verbose=1` 时只返回
浏览器那一半需要的东西。

## 环境要求与已知限制

- **DSH 0.4.0-rc.1 或更新的 0.4.x。** 清单把 `engines.dsh` 声明为
  `^0.4.0-rc.1`。0.4.0 运行时把 timer 服务键移到了 `std:timer`，用 session 的
  origin 加 `subagents.rootOf()` 取代了 `agents.roots()`/`agents.isOwnedBy()`，用
  `jobs.events.subscribe()` 取代了 `jobs.onJobsChanged()`，并用
  `shell.execute()` 取代了 `shell.run()`。这一版用的就是这些接口；在更老的 DSH
  上它会被 `engines.dsh` 拒绝，而不是运行到一半才失败。
- **声音仅限 Windows**：默认完成提示音播放
  `[System.Media.SystemSounds]::Asterisk`，出错轮次播放
  `[System.Media.SystemSounds]::Hand`，二者都通过组合出来的 `shell` 服务执行。
  自定义 `.mp3` 和 `.wav` 铃声用 `mciSendString` 经 `mpegvideo` 设备播放，
  因此每次响铃都能带上自己的音量。在其他平台上插件能加载、能弹 toast，但不出声。
  移植的办法就是把 `play()` 里的命令换成 `afplay` / `paplay`。
- **响铃命令带着一份解析过的 sandbox policy。** 有约束的 shell 服务会拒绝一份没带
  policy 的命令，而部署默认的那个模式可能宿主根本执行不了 —— 在构建这个插件的机器
  上，`workspace-write` 就是跑不起来的：Windows ACL 运行器要求临时根目录位于工作区
  之外，而工作区是用户主目录，于是受约束的命令**一条都跑不了**，不带 policy 的命令
  则被直接拒绝。因此 policy 是每次响铃时针对被通报的那个会话解析的
  （`sandboxPolicy.resolve({ session })`），用的是那个会话自己的权限，绝不放大它。
  在这样的宿主上，被约束在 `workspace-write` 的会话会保持静音；`?verbose=1` 会在
  `lastError` 里给出原因，在 `lastPolicy` 里给出解析出的模式。
- Toast 需要页面开着；声音不需要。
- **Windows 系统通知使用浏览器/Electron 的 `Notification` API。** DSH Desktop
  的应用窗口会授予通知权限；在普通浏览器里需要为 DSH 来源允许通知，否则完成时会
  退回 DSH 内 toast。非 Windows 客户端始终使用 DSH 内 toast。
- 浏览器那一半每秒通过 `/dsh-work-done-bell/state` 轮询宿主，这个轮询同时携带
  页面的聚焦/可见状态。没有推送通道：包之间被认可的方向是 浏览器 -> 宿主。
  页面不在时没有前台上报，因此提示音照常播放；过期的上报 5 秒后失效。
- Toast 显示工作区名称和会话标题；只有在这两个名称都取不到时，才退回显示短会话
  id。

## 开发

五套测试，都不需要 DSH 在跑：

```sh
npm test                           # 五套全跑
node test/state-machine.test.mjs   # 决策表，跑在手动时钟上
node test/integration.test.mjs     # 插件装在一个真实的 cordis 应用里
node test/client-bundle.test.mjs   # 浏览器 bundle 的契约
node test/icon.test.mjs            # 插件图标的清单与 SVG 契约
node test/docs-parity.test.mjs     # 两份 README 共用的骨架
```

第六套是可选的：它需要 profile 里真的装过这个插件，光有检出仓库不行；没装的时候
它会干净地跳过：

```sh
npm run test:profile               # 按*已安装*的形态从 profile 里加载插件
```

`integration.test.mjs` 是最要紧的一套：它用一个真实的 `@deepseek-ai/cordis` 应用加桩
服务启动，断言 `apply` 跑起来了、`ctx.inject` 触发了、七个 HTTP 路由都注册了。这个
插件的早期版本在 apply 时读一次 `ctx.get('webServer')`，又不加保护地调用
一个生命周期钩子；它看起来一切正常，生产里却什么都没注册 —— 因为宿主组合的一行
是在*启动过程中*挂载的，那时候它的服务还不存在。

测试需要能从仓库解析到 DSH 0.4.0-rc.1 随附的这几个包：`@deepseek-ai/cordis` 4.3.0、
`@deepseek-ai/cordis-plugin-timer` 1.4.0、`@deepseek-ai/schemastery` 3.21.0 和
`@deepseek-ai/cosmokit` 1.11.0。`node_modules` 已 gitignore，所以这些链接只留在
本地。timer 的版本有讲究：1.4.0 注册的是插件注入的 `std:timer` 服务，老版本 timer
注册的是 `timer`，插件根本不会激活。DSH Desktop 把这些包放在 `app.asar` 里；请从
安装里把它们解出来再链接，或链接版本匹配的发布包，不要再用过时的全局 npm 副本：

```powershell
$repo  = (Get-Location).Path   # 当前检出的仓库
$dsh   = "<extracted DSH 0.4.0-rc.1>\node_modules\@deepseek-ai"
New-Item -ItemType Directory -Force -Path "$repo\node_modules\@deepseek-ai" | Out-Null
foreach ($p in 'cordis','cordis-plugin-timer','schemastery','cosmokit') {
  New-Item -ItemType Junction -Path "$repo\node_modules\@deepseek-ai\$p" -Target "$dsh\$p"
}
```

`docs-parity.test.mjs` 守住两份 README 不漂移：标题骨架、代码块、表格、行内技术
名词都必须一致。它判断不了行文，但只要一种语言多出一节而另一种没有，它立刻失败。

## 目录结构

```
lib/index.js      宿主一半 —— 静默状态机、声音、HTTP 路由
client/client.js  浏览器一半 —— shell.overlay 的 toast 栈、开关与设置
icon.svg          插件 logo —— DeepSeek 鲸鱼加右下角 🔔 徽标
cordis.patch.yml  这个包贡献的那一行组合
test/             决策表、真实 cordis 集成、客户端、图标与 README 契约
```

## 许可证

MIT
