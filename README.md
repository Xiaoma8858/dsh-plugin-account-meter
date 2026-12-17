# Account meter

Adds two read-only surfaces to the DeepSeek Harness Web UI:

- **Session header balance** — a compact pill at the right of the session header showing the available DeepSeek account balance (topped-up balance + granted balance). It refreshes every 15 seconds, on focus/visibility changes, on reconnects, and after each turn boundary. Click it to refresh immediately; its tooltip shows the topped-up balance, granted balance, and platform cumulative spend.
- **Turn cost** — a pill in the completed-turn action row, showing how much account balance the turn consumed. It is rendered by the `conversation.chat.assistant-actions` slot, so it sits in the same row as the token usage (`用量 … tok`) and the built-in actions; the current host exposes no slot after the branch control and usage pill, so the order is copy/feedback → cost → branch → usage → time. Click it to refresh; its tooltip explains the before/after balance.

## Data source

The host half registers the owner-only route `GET /dsh-plugin/account-meter/snapshot`. On an HTTP(S) page it asks the running DeepSeek account provider for the current Platform grant and reads `GET /api/v0/users/get_user_summary` on the account service's origin (the same endpoint the shipped Account settings uses), which also supplies `total_costs`. The token stays on the Host and is never returned to the browser. On the Desktop app's private-scheme page (`dsh-app://`), or whenever the route is unavailable or fails, the browser falls back to the account Remote's sanitized balance read; that path exposes wallet balances only, not `total_costs`.

Per-turn consumption is calculated from observations taken shortly before the turn started and the latest sample within five minutes after the turn ended: the change in platform cumulative spend (`total_costs`) when both samples provide it, otherwise the change in total wallet balance. The five-minute post-turn window is deliberate: DeepSeek can post a turn's charges in delayed installments, and the displayed value keeps updating during the window as those installments arrive. To avoid counting the same late installment twice, a turn whose previous turn has not finished its window starts from that previous turn's settlement sample; charges that land inside the previous turn's window are attributed there. A turn shows `—` when no usable observation exists on one side of the turn (for example, a turn already running when the plugin was enabled, or a start sample older than 60 seconds), or when the account is signed out or its balance cannot be read. On the wallet-delta path, a top-up inside the interval, another client's or session's spending, or trial/bonus adjustments can affect the observed change. The widget samples every 15 seconds, at turn boundaries, on focus/visibility changes, and on reconnects; it keeps up to 600 observations in browser storage (about 2.5 hours of polling).

The balance and cost figures use up to four decimal places (truncated) to make sub-cent turn costs visible; the Account settings page uses two decimals.

## Display details

- The session-header pill shows topped-up + granted balance. Clicking it refreshes immediately; its tooltip breaks down topped-up, granted, and (on the HTTP route) cumulative spend. A failed refresh keeps the last successful value dimmed and explains the failure instead of clearing it.
- The turn pill appears for every completed turn that has a finalized message, whether or not the host could derive exact token accounting. While the five-minute post-turn window is still open, a positive result is provisional and a still-zero result shows `消耗 …`; the pill updates automatically as late charges arrive. Turns with no before sample show `消耗 —` with an explanation that refreshing cannot recover the past. Compact performance mode still renders the cost pill because it does not own the host's performance preference.
- Both controls use concise accessible names and an `aria-describedby` hidden description for the details, plus native `title` tooltips.

## Requirements

- A signed-in DeepSeek account (`deepseek-account` model provider). In API-key-only or third-party provider setups the balance is unavailable and both widgets show a dash or signed-out state.
- No configuration and no extra dependencies.

## Privacy

The browser receives only wallet amounts, cumulative cost amounts, currency codes, a timestamp, and, on the HTTP route, an optional account identifier used solely to reset observation history when the account changes. Account credentials, cookies, and raw Platform responses stay in the Host process. The route is owner-only and uses the normal Harness session authentication and source checks.

## Disabling

Turning the plugin off removes both slot entries, the route, the 15-second poller, and its persisted observation history is no longer read. The observation history is kept in browser localStorage under `dsh-account-meter:v1` and stores only timestamps and per-currency totals.
