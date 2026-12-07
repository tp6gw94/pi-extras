# 決策稽核

[English](README.md)

- `/decision-audit-herdr`：這個 Pi 會話沒有可開啟的報告時，自動產出並開啟。已經有報告時，切回仍連線的原分頁；分頁已關就重開同一份。
- `/decision-audit-herdr refresh`：重新稽核目前任務並開啟新版，保留舊報告的留言。
- `/decision-audit-herdr load <檔名>`：直接開既有 JSON 報告，不重跑稽核。可用絕對路徑，或相對於目前 Pi 工作目錄的路徑。

在 Pi 輸入 `/decision-audit-herdr` 後按空白鍵，會看到 `refresh` 和 `load` 的建議。選 `load` 後會留一格空白，接著輸入檔名即可。

如果 Git 工作區和首次開啟報告時不同，TUI 會顯示提醒，不會自動重跑。內建技能也可用 `/skill:pi-decision-audit` 直接呼叫。

## 瀏覽與留言

- `j`／`k` 逐筆切換；`d`／`u` 跳到下一個／上一個主題的第一筆。右欄太長時，用 `PgDn`／`PgUp` 捲動明細。
- `c` 為目前這筆留言，Enter 儲存草稿，不會立刻送出。左欄以 `1*`、`2*` 標示每筆決策的留言數，包含草稿、已送出的留言與 Pi 回覆。
- `Ctrl+Enter`（或 `s`）確認後，把所有草稿送給 **Main（這個 Pi）**。只送到開啟報告的會話，不會跟著視窗焦點改送。
- Tab 在明細和留言之間跳轉，`[`／`]` 切換留言串，`r` 在目前串中寫回覆草稿。Pi 可以只在對話回應，也可以用 `decision_audit_reply` 把答案貼回原串。
- `q` 離開。在同一個已儲存的 Pi 會話重新開啟同一份報告，會保留留言。Pi 離線後不會改送；若顯示送達未確認，請先看主對話再追問。

Herdr 只負責開分頁，不必安裝 mod。也能在 pi-extras 的 checkout 內執行 `node extensions/decision-audit/view.mjs /path/to/report.json`，不靠 Herdr 或 Pi 連線直接讀報告。
