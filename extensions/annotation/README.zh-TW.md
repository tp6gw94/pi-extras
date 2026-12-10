# Pi 標註

在終端機 App 裡標註進行中的 Pi 對話。你可以閱讀對話、寫下註記，並把註記送給 Pi，不必離開終端機。App 會連上位於同一個工作目錄的 Pi session，因此對話更新時也看得到。

`/annotate-herdr` 會在一般的 Herdr 終端機分頁開啟這個 App，不需要安裝 Herdr mod。

## 安裝

請使用 Node.js 22.19 或更新版本。若要用 `/annotate-herdr`，請安裝 Herdr 桌面版。

如果還沒安裝，先在 Pi 執行 `pi install git:github.com/tp6gw94/pi-extras`。

用 npm 安裝 `pi-extras` 後，`pi-annotate` 會出現在 `PATH`。

若是 Git checkout，先安裝套件相依一次，再從 checkout 執行 App：

```sh
npm install
node extensions/annotation/bin/pi-annotate.mjs
```

## 啟動 App

在終端機執行 `pi-annotate`。App 會標註工作目錄與啟動目錄相同的進行中 Pi session。加上 `--cwd <dir>` 可以標註其他目錄的 Pi session，加上 `--annotation-dir <dir>` 則改用其他 registry 目錄。

App 只會在這個確切目錄尋找進行中的 Pi session，不會往上或往下層目錄找。只有一個 session 在跑時，App 直接連上。同時有多個時，App 會顯示選單。

找不到 session 時，App 會說明原因。請在該目錄啟動 Pi，或在原本的 Pi session 執行 `/reload`，再重新搜尋。Pi 會在標註 extension 載入時把 session 發布給 App。

### 在 Herdr 開啟 App

在 Herdr 桌面版的本機 Pi session 執行 `/annotate-herdr`。指令會用來源 session 的工作目錄，在 Herdr 終端機分頁開啟 App。再次執行會回到仍開著的 App。切換 Herdr 面板的焦點，不會改變 App 裡選好的 Pi。

如果是用 `/annotate-herdr` 開啟的，按 `q` 會結束審閱並關閉審閱面板。只有在審閱面板是分頁裡最後一個面板時，Herdr 才會關閉分頁。

要自己開分頁，可以用 Herdr CLI。執行檔路徑必須是絕對路徑：

```sh
herdr-app do tab.new --name "Pi Annotation" --folder "$PWD" --argv '["/absolute/path/to/pi-annotate"]'
```

## 標註對話

寬視窗左側顯示訊息索引。窄視窗把整個寬度留給對話。註記和 Pi 的簡短回覆會顯示在引用的行下方。按 `Tab` 可閱讀完整註記和回覆。

- `j`、`k` 逐行移動，`,`、`.` 跳到上一則或下一則訊息，`{`、`}` 跳到上一則或下一則註記。
- `c` 在目前這行留言。要選多行，先按 `v`。`Ctrl+S` 只儲存，不送出。
- `E` 編輯待送出的註記，`D` 刪除，`R` 追問既有留言串。在回覆編輯器按 `Ctrl+Enter`，就會送回同一個 session。
- `a` 顯示或隱藏對話裡由 Pi 新增的註記。按 `?` 查看其他快捷鍵。

## 把註記送給 Pi

在審閱畫面按 `S` 或 `Ctrl+Enter`，把所有待送出的註記合成一則訊息，送給原本的 Pi。已送出、已指定到留言串，或已附加到 Pi 輸入框的註記不會重送。引用文字已變更的註記會保留為待送出。只想附加到 Pi 輸入框、不直接送出時，按 `A`。

要單獨送一則註記，按 `s` 選擇目的地：

- **Original** 把註記送到你正在閱讀的 Pi session。
- **New session** 另開乾淨的 Pi session，只帶入註記和引用的文字，不複製來源對話。
- **Fork session** 從來源 Pi 的目前分支開一個子 session，保留該分支的對話。

同一串的追問沿用同一個 Pi session，回答也留在原串。即使重開 App，也不用再選目的地。另一個標註串可以選不同的去處。

## 舊 Herdr mod 的註記

舊 Herdr mod 存下來的註記會留在原本的 per-session 資料路徑，App 讀得到。

只存在舊 mod 本機儲存區的草稿不會搬到 TUI。

套件仍保留舊 mod 和安裝程式供回退。新版 `/annotate-herdr` 不會啟動 mod，也不會變更現有 Herdr 設定。
