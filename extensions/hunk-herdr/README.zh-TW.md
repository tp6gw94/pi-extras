# hunk-herdr

[English](README.md)

在 Herdr 新分頁開啟這個 Pi session 的工作目錄差異，並把 Hunk 的審閱註記帶回 Pi。

需要 Herdr Desktop，以及啟動 Pi 的 PATH 上有 Hunk 0.25.0 以上。

## 開啟審閱

在 Herdr 終端機執行 `/hunk-herdr`。pi-extras 會在有呼叫端終端機的 space 開新分頁執行 `hunk diff`，`folder` 設為這個 Pi 的工作目錄。Hunk 會以 Pi PATH 上的絕對路徑執行，所以沒有繼承該 PATH 的 login shell 也會跑到同一個 Hunk。

在審閱畫面按 `q` 會結束 Hunk 並關閉審閱窗格。只有當它是分頁中最後一個窗格時，Herdr 才會關閉分頁。其他窗格和開啟審閱的 Pi 都會保留。

## 把註記送給 Pi

在 Hunk 按 Ctrl+Enter。如果這批註記包含新留言串，請選擇目的地：

- **Main (this Pi)** 把這批要送給 Main 的註記合併成一則訊息。預設由開啟分頁的 Pi 接收。
- **New Pi (background thread)** 在審閱中的 worktree 為每串留言啟動獨立的 Pi session。Pi 可以在 Hunk 貼回 Agent Note。

Pi 收到註記後，同一串留言的後續回覆會沿用 Main 或 Background。目的地選單只影響這批註記裡的新留言串。

Background 會沿用原本 Pi 的 Node 執行檔與 CLI 入口，不需要在 Herdr Desktop 登入 shell 的 PATH 上找到 `pi` 或 `node`。

如果 Main 已離線或已切換對話，Hunk 會列出仍在執行、有載入本擴充功能，且工作資料夾與開啟審閱時相同的互動式 Pi。只要是同一個系統帳號，即使各個 Pi 的 `TMPDIR` 不同，Hunk 也找得到。即使只有一個，也要自己選。選定的 Pi 會成為這個 Hunk 視窗的 Main，接收這一批註記及原有 Main 留言串的後續回覆。已送達且未修改的註記不會重送。如果取消選擇或找不到可用的 Pi，要送給 Main 的註記會保留待送。

Main 開始處理這則訊息時，Hunk 才會確認送達。如果 Main 忙碌，等待結束時訊息可能仍在排隊。重試前，請先確認該次送件指定的 Pi 是否已收到訊息。Hunk 只會把這些註記重送給同一個 Pi。如果這個 Pi 已關閉，這些註記會保留待送。其他註記仍可送給新的 Main 或背景 Pi。

這個 Hunk 視窗只會停用 `send-to-pi` 這個 extension，因此舊的挑選器不會重複送出同一批註記。

## 說明

- 審閱註記留在 Hunk。Pi 只會收到 follow-up 訊息，不會寫入 Hunk。
- 同一個 Hunk 視窗內，同一個 worktree 的背景交接會依序執行。不同審閱視窗不會互相協調，請勿在不同視窗同時啟動會修改相同檔案的工作。
- 背景回覆會以 Agent Note 貼回同一個留言串。即使回覆失敗，註記仍然已經送達該背景對話。
