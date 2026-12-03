# hunk-herdr

[English](README.md)

在 Herdr 新分頁開啟這個 Pi session 的工作目錄差異，並把 Hunk 的審閱註記帶回 Pi。

需要 Herdr Desktop，以及啟動 Pi 的 PATH 上有 Hunk 0.25.0 以上。

## 開啟審閱

在 Herdr 終端機執行 `/hunk-herdr`。pi-extras 會在有呼叫端終端機的 space 開新分頁執行 `hunk diff`，`folder` 設為這個 Pi 的工作目錄。Hunk 會以 Pi PATH 上的絕對路徑執行，所以沒有繼承該 PATH 的 login shell 也會跑到同一個 Hunk。

分頁只會拿到一項能連回這個 Pi session 的能力。socket 位於私人的暫存目錄，Pi 在 `/new`、`/reload` 與離開時會移除它。

## 把註記送給 Pi

在 Hunk 分頁按 Ctrl+Enter，選一個目的地：

- **Main (this Pi)** 會把所有尚未送出的使用者註記，合併成一則 follow-up 送給開啟這個分頁的 Pi session。它不會從焦點或工作目錄推測對象。
- **New Pi (background thread)** 會在審閱中的 worktree、於這個對話之外啟動 Pi，並依註記的根留言分組。每個根留言保留一個背景對話，可選擇把 Agent Note 回覆貼回該留言串。

Background 會沿用原本 Pi 的 Node 執行檔與 CLI 入口，不需要在 Herdr Desktop 登入 shell 的 PATH 上找到 `pi` 或 `node`。

如果 Main 回報 Pi 已離線或 session 不符，代表註記未送出，你可以重新選擇任一個目的地。Main 不會改送另一個 Pi。如果分頁在原本的 Pi session 結束後才開啟，Main 無法使用，但仍可選擇 Background。

Main 只在原本的 Pi 開始處理完全相符的 follow-up 使用者訊息後確認送達。如果 Pi 忙碌，等待結束時訊息仍在佇列，Main 就無法確認。Hunk 仍可選取這些註記，但該訊息之後仍可能執行。重試任一個目的地前，請先檢查原本的 Pi，避免重複處理。

這個 Hunk 視窗只會停用 `send-to-pi` 這個 extension，因此舊的挑選器不會重複送出同一批註記。

## 說明

- 審閱註記留在 Hunk。Pi 只會收到 follow-up 訊息，不會寫入 Hunk。
- 同一個 Hunk 視窗內，同一個 worktree 的背景交接會依序執行。不同審閱視窗不會互相協調，請勿在不同視窗同時啟動會修改相同檔案的工作。
- 背景回覆會以 Agent Note 貼回同一個留言串。即使回覆失敗，註記仍然已經送達該背景對話。
