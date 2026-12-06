# ISSUE-20261116-01 · `/chat/stream` 的 loopback+Bearer 兜底可绕过用户身份

| 项 | 内容 |
|---|---|
| **状态** | ✅ **已修复**（v1.9.6） |
| **发现** | 2026-11-16 09:27 |
| **修复** | 2026-11-16（v1.9.6） |
| **记录** | 2026-12-06（补档） |
| **影响版本** | ≤ v1.9.5 |

---

## 一、现象

用户在 DSH 会话列表看到一条**陌生的 "Hi" 会话**，确认自己未发送过，怀疑被入侵。

排查 `access-log.jsonl` 定位到：

```
2026-11-16 09:27:06  POST /chat/stream  ip=127.0.0.1  sessionId=null
UA: Mozilla/5.0 (Linux; Android 10; Mobile) AppleWebKit/537.36
    (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 DSH
```

当日共 **7 次**同类请求，全部来自 `127.0.0.1` 且 `sessionId=null`：

```
09:03:26  09:06:19  09:08:20  09:17:21  09:23:35  09:27:06  11:32:27
```

## 二、根因

`/chat/stream` 在 `HUMAN_ENDPOINTS` 内，但 loopback+Bearer 兜底**未排除它**：

```js
// v1.9.5 及以前
if (!humanSession && !isFileDownload && !isDirectDownload
    && isLoopback && apiToken && providedToken && safeEqual(providedToken, apiToken)) {
  humanSession = { username: '__gateway_token__', role: ROLE_ADMIN, via: 'loopback-token' }
}
```

`__gateway_token__` 是**伪身份**，不对应任何真实用户。它调用 `/chat/stream` 时：

- 会话归属无法确定（无真实 uid）
- 审计日志 `sessionId=null`，无法回溯
- 每次请求**新建一条游离会话**，污染会话列表
- 该伪身份是 `ROLE_ADMIN`，权限高于普通用户

> 代码注释已说明该兜底是「给本地调试用」，且已对 `/file/<token>`、`/dl/<token>` 排除
> （因票据绑真实 uid）。**但 `/chat/stream` 未被排除** —— 它会创建持久化会话数据，
> 同样需要真实用户归属。

## 三、修复（v1.9.6）

```js
const NO_LOOPBACK_FALLBACK = ['/chat/stream']
if (!humanSession && !isFileDownload && !isDirectDownload
    && !NO_LOOPBACK_FALLBACK.includes(subPath)
    && isLoopback && apiToken && providedToken && safeEqual(providedToken, apiToken)) {
  ...
}
```

**判据（已写进代码注释）**：这个端点会不会**创建绑用户的持久化数据**？

| 端点 | 判定 |
|---|---|
| `/file/<token>`、`/dl/<token>` | 票据绑 uid，伪身份签了也用不了 → 排除 |
| `/chat/stream` | 会创建会话并落盘，伪身份不属于任何真实用户 → **排除** |

**代价**：本地 curl 调试 `/chat/stream` 需要真实 cookie。可接受 ——
调试 SSE 本就应在真实登录态下做，否则测的不是用户实际走的那条路。

## 四、排查证据（供复查）

**证据 1**：7 次 POST 全部 `sessionId: null`

**证据 2**：09:36 才发生 `mobile-login`（说明 09:27 时无真实会话）

```
09:36:00  POST /mobile-login  ip=<客户端公网IP>  → sessionId 7c6d8347-...
09:36:08  POST /mobile-login  ip=<客户端公网IP>  → sessionId b46da548-...
```

**证据 3**：真机 UA vs App UA 对比

```
真机 WebView（华为 VRD-AL10）: ... Android 10; VRD-AL10 Build/HUAWEIVRD-AL10; wv)
                                     ^^^^^^^^ 有具体机型              ^^ 有 wv

App 发出的:                  ... Android 10; Mobile) ... Chrome/120.0.0.0 ... DSH
                                     ^^^^^^^^^^^^^^^^^^ 无机型        ^^^^ 无 wv
```

**排除项**：
- ❌ 不是外部入侵：7 次请求源 IP 均为 `127.0.0.1`（回环）
- ❌ 不是匿名访问：同时段 `human-endpoint-denied` 共 15 条，均不含 `/chat/stream`
- ✅ 确认为本机 Android App 发起（UA 末尾 `DSH` 后缀 + 无机型）

## 五、遗留（未处理，另行跟进）

### P1 · App UA 不可区分

App 硬编码通用 Android UA（无机型、无 `wv`），日志中无法区分「App」与「伪造 UA 的脚本」。

建议：`... Safari/537.36 DSHApp/0.9.0`

### P2 · 审计日志缺 uid

`appendAccessLog` 无 `uid` / `username` / `via` 字段，
「谁发起了这条请求」只能靠 UA + IP 推断。

## 六、相关文件

| 文件 | 说明 |
|---|---|
| `lib/index.js` | `HUMAN_ENDPOINTS` 定义 / `NO_LOOPBACK_FALLBACK` / `/chat/stream` 处理 |
| `~/.dsh/data/dsh-postapi-bridge/access-log.jsonl` | 审计日志 |
