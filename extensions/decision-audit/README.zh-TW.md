# 決策稽核

[English](README.md)

執行 `/decision-audit [範圍]`，Pi 會稽核它替你做的選擇、產出 JSON，並在 Herdr 開啟雙欄報告。分頁一打開就顯示第一筆。既有報告可用 `/decision-audit-herdr /絕對路徑/report.json` 開啟。內建技能也可用 `/skill:pi-decision-audit` 直接呼叫；名稱不同，不會蓋掉另外安裝的 `decision-audit` 技能。

## 瀏覽與留言

- `j`／`k` 切換決策，`d`／`u` 捲動明細。
- `c` 為目前這筆留言，Enter 儲存草稿，不會立刻送出。
- `Ctrl+Enter`（或 `s`）確認後，把所有草稿送給 **Main（這個 Pi）**。只送到開啟報告的會話，不會跟著視窗焦點改送。
- Tab 在明細和留言之間跳轉，`[`／`]` 切換留言串，`r` 在目前串中寫回覆草稿。Pi 可以只在對話回應，也可以用 `decision_audit_reply` 把答案貼回原串。
- `q` 離開。在同一個已儲存的 Pi 會話重新開啟同一份報告，會保留留言。Pi 離線後不會改送；若顯示送達未確認，請先看主對話再追問。

Herdr 只負責開分頁，不必安裝 mod。也能在 pi-extras 的 checkout 內執行 `node extensions/decision-audit/view.mjs /path/to/report.json`，不靠 Herdr 或 Pi 連線直接讀報告。
