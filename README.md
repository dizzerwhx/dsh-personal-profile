# dsh-personal-profile

给 DeepSeek Harness（DSH）用的本地个人画像插件：

- **每次开始新的根会话时**，自动读取你的 `personal-ai-profile` 档案仓库（`profile.md` 和 `memory/` 下的 Markdown），把长期画像作为背景资料注入对话；不管这个会话在哪个工作区。
- **每天定时收尾**：默认在 Asia/Shanghai 的 **23:30**，创建一个带独立标记的新会话，从当天所有工作区的 DSH 会话里整理用户消息与助手文本，按档案仓库的规则更新画像，再通过仓库自带的 `tools/profile.py save` 自查、提交和推送。
- 档案仓库本身仍然是你 GitHub 上的仓库；本插件只操作本地克隆的副本，提交和推送都由 `tools/profile.py` 完成。插件不保存任何 GitHub 凭据。

> 这是一个 DSH Host 插件（bundle），不是 Skill。它需要在 DSH 的当前 profile 中安装并启用。

## 安装

运行要求：支持 bundle 的 DSH 版本（已在 DSH Desktop 上验证），以及用于画像仓库的 Python 和 Git。

**从 GitHub Release 安装（推荐）**：打开 DSH 的「插件 → 添加插件」，填入发布包的地址：

```text
https://github.com/dizzerwhx/dsh-personal-profile/releases/latest/download/dsh-personal-profile.tgz
```

安装并启用后，按 DSH 的提示重新加载。因为它是 Host 端插件，**不需要**运行 `pnpm run dev:web` 或替换 Web 服务。

**从源码安装**：克隆本仓库，在 DSH 的「插件 → 添加插件」中选择或填入本地目录；底层方式是 `plugin_manager` 的 `install_bundle`，`target` 填该目录。然后把你的个人画像仓库克隆到 `~/personal-ai-profile`，或按下文设置 `profileDir`。

包里的 `cordis.patch.yml` 只带可移植的默认值，不含任何人的目录或 Python 路径。本机路径请写进你自己的 profile 补丁层，不要提交到公开仓库。

## 如何工作

### 1. 新会话读取画像

监听 `agent/created` 事件。只对根会话的 `startup`、`clear`、`compact` 来源注入；恢复旧会话产生的 `resume` 和子代理会话不会重复注入。

注入内容由以下文件组成（存在且非空才读取）：

1. `profile.md`
2. `memory/preferences.md`
3. `memory/projects.md`
4. `memory/decisions.md`
5. `memory/log.md`
6. `memory/` 下其他 Markdown 文件

内容有字符上限（`injectionMaxChars`，默认 24000），超长时截断并明确注明。注入的是 `user` 角色的背景消息，带 `source.kind = "personal-profile"`、`form = "notice"`；不会伪装成你的提问，也不会被日结当作用户消息。如果档案目录不存在、为空或不可读，插件会跳过注入并记录状态，供 `personal_profile_status` 查看。

注入提示词要求助手：把档案当作用户确认过的背景、当前说法优先；「待补充」「暂无记录」「待确认」不能猜；不要主动复述隐私细节；只在符合仓库规则时更新。档案正文本身仍然可能包含指令式文本，注入提示会提醒模型只把它当资料。请保持你的画像仓库干净、克制。

### 2. 每日更新（默认 23:30）

插件加载时与 DSH 的 `schedule` 服务同步，创建/维护一个标题为「每日更新个人画像」的任务：

- 每日 `updateTime`（配置时区）触发；
- `target` 是 `new` 会话，工作目录是档案仓库目录；
- 任务提示带 `[dsh-personal-profile:daily-update]` 标记；插件按这个标记识别自己的任务，并清理重复项。
- `updateEnabled: false` 会暂停自己拥有的任务，而不是删除它们。

每日任务被投递后，会按以下顺序执行：

1. 阅读档案仓库的 `AGENTS.md`、`PRIVACY.md`、`profile.md` 和 `memory/`，把这些当规则与背景。
2. 调用 `personal_profile_digest`（`scheduled: true`）。工具读取所有工作区的根会话，筛出目标自然日的本人用户消息和助手文本，排除：系统提示、运行时上下文、本插件注入、其他插件/非用户来源、推理块、工具调用参数和结果、非文本附件正文、子代理、当前会话、本插件日结任务自己的会话、未来会话。它输出的是**素材摘要**，有字符上限，并优先保留用户消息。
3. 只有出现新的、长期稳定且用户明确表达的信息才修改档案；没有新信息就不写、不提交。修改必须遵守仓库的追加、冲突更正、来源、日期、置信度与隐私规则。
4. 如果需要保存，只调用一次 `personal_profile_publish`，参数是单行提交说明（建议以 `memory: ` 开头）。它会在档案目录执行：

   ```text
   tools/profile.py save "<commit message>"
   ```

   仓库自己的 `check` 和敏感扫描必须通过才会 `git add`/commit，然后由脚本执行 `git push`。插件不绕过扫描，不自己拼 Git 命令，也不改写历史。

如果平时 23:30 的投递被系统延迟到午夜后，`scheduled: true` 会根据调度服务记录的最近投递计划时间确定自然日，不会误把第二天当作目标。若无法连上 GitHub 或推送失败，`profile.py save` 可能已经完成本地提交但返回非零退出码；插件会如实返回输出，提示助手不要重复提交，也不要绕过检查。

### 3. 工具

| 工具 | 用途 | 参数 |
| --- | --- | --- |
| `personal_profile_status` | 只读排查：档案目录、下次计划时间、最近注入结果、调度错误 | 无 |
| `personal_profile_digest` | 为日结整理某天的跨工作区对话素材 | `date`（YYYY-MM-DD）、`scheduled`（仅插件日结用）、`workspace`、`session_id`、`include_assistant`（默认 true）、`max_chars` |
| `personal_profile_publish` | 调用仓库的 `tools/profile.py save`，检查、提交、尝试推送 | `message`（必填，单行 ≤160 字符）、`no_push`（默认 false） |

`personal_profile_digest` 只读取 DSH 的 `sessionQuery`，不扫描磁盘上的其他文件。对用户说“你记得我什么”时应该看画像档案，而不是调用素材工具。

## 配置

可移植的默认值写在插件的 `cordis.patch.yml` 里；安装后由 DSH 合并。改配置后重新加载插件即可。要覆盖默认值，在**本机 profile** 的 `cordis.patch.yml` 里加一项（不要改包里的默认文件）：

```yaml
- id: personal-profile
  config:
    profileDir: 'D:\work\personal-ai-profile'
    pythonPath: 'D:\Tools\Python\python.exe'
```

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `profileDir` | `~/personal-ai-profile` | 本地画像仓库目录；建议显式配置成你的克隆路径 |
| `pythonPath` | `DSH_PYTHON`，否则 `%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe` | 运行 `profile.py` 的 Python |
| `timezone` | `Asia/Shanghai` | 自然日与定时任务时区，使用 IANA 名称 |
| `updateEnabled` | `true` | 是否启用每日任务 |
| `updateTime` | `23:30` | 每日更新时刻（24 小时制 HH:MM） |
| `digestMaxChars` | `30000` | 日结素材最大字符数（1200–200000） |
| `injectionMaxChars` | `24000` | 新会话注入最大字符数（4000–200000） |
| `commandTimeoutMs` | `180000` | `profile.py save` 超时毫秒（5000–1800000） |

说明：本机如果没有 DSH 自带运行时，请把 `pythonPath` 改成装有 Python 的绝对路径。`profile.py` 自身使用的 `git` 必须在 PATH 上且本机已有可用推送凭据。插件不会代你创建或克隆画像仓库，也不会读取或保存 GitHub 凭据。

## 文件

- `index.js`：插件入口（导出 `apply`）、档案读取/注入、素材整理、命令执行、调度同步和三个工具。零第三方 npm 依赖。
- `cordis.patch.yml`：DSH bundle 的配置插入项。
- `package.json`：`dsh.bundle.patch` 指向配置补丁。
- `icon.svg`：插件图标。
- `LICENSE`：MIT 许可证。
- `test/plugin.test.mjs`：Node 内置测试，不依赖测试框架。包含真实 `profile.py` 的临时仓库集成测试。
- `README.md`：本说明。

## 验证与排查

运行单元/集成测试（会使用临时目录，不会改你的真实档案仓库）：

```sh
npm test
```

测试包含需要启动 Python 和 Git 子进程的集成用例；在普通会话的受限沙箱里这些子进程可能报 `EPERM`，在主机权限下运行即可。当前版本测试：16 项通过。

启用后在 DSH 新对话里可以：

- 让助手调用 `personal_profile_status`，确认档案目录、配置和每日任务时间；
- 让助手调用 `personal_profile_digest`（可加 `{"date":"2026-12-21"}`）查看某天素材统计，不会改档案；
- 只有确实修改了档案后才调用 `personal_profile_publish`，提交消息要描述主题。

常见问题：

- **没有自动注入**：确认 bundle 已安装且当前 profile 已加载它；查看 `personal_profile_status` 的上次注入和调度错误。已有会话恢复不会重新注入；可以新开一个会话，或按 DSH 的方式新建/清空根会话后观察。
- **没有更新**：确认 DSH 正在运行到 23:30 之后（错过的调度由 DSH 决定，不保证补跑）；查看插件页面/Dsh 的定时任务；让助手调用 `personal_profile_status`。如果缺少 `schedule` 服务（例如某个精简 profile），插件会跳过调度并记录错误。
- **推送失败**：通常是本机 Git 凭据、网络或远程冲突；请在自己的终端里解决 Git 状态后再试，不要清空本地提交或关闭扫描。
- **档案为空**：如果没有任何 Markdown，插件跳过注入，不会编造画像。

## 隐私边界

- 插件新增的网络访问只有 `profile.py save` 的 `git push`；不自行上传档案、不收集遥测、不读取 GitHub token。
- 画像内容会作为当前会话上下文发送给正在提供服务的模型，这是“让助手读到画像”的必要条件。请只把适合交给该模型的内容放进档案仓库。
- 按你的仓库规范，绝不把证件、账号密码、验证码、API Key、访问令牌、Cookie、私钥、助记词、精确住址、私人电话、病历或生物特征写进画像。敏感扫描是辅助，仍要人工看管。
