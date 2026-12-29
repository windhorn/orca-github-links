# GitHub Links

開いているワークスペースの PR と関連する Issue を、Orca のステータスバーに `PR #番号`、`Issue #番号` と表示するプラグインです。クリックすると、GitHub のページがブラウザで開きます。

- 色で状態がわかります（PR はオープン、ドラフト、マージ済み、クローズ。Issue はオープン、完了、それ以外のクローズ）。マウスを重ねると、状態とタイトルが出ます。
- 関連する Issue が複数あれば、4 件まで並べます。5 件以上あるときは 3 件と「他 N 件」を並べます。「他 N 件」をクリックすると、残りの Issue がまとめて開きます。
- PR も関連する Issue もないときは、何も表示しません。
- コマンドパレットの「PR を GitHub で開く」と「関連 Issue を GitHub で開く」からも開けます。開くものがないときや調べられなかったときは、通知で知らせます。
- フォークから親リポジトリに出した PR も見つけます。

表示は、ワークスペースを切り替えたときと、エージェントが作業を終えたときに更新されます。それ以外の方法で作った PR や、あとからリンクした Issue は、1 分ほどで表示されます。

## 関連する Issue

次の 2 種類を表示します。両方に当てはまる Issue は 1 つにまとめます。

### Orca でワークスペースにリンクした Issue

PR を作る前から表示されます。サイドバーのワークスペースを右クリックして「詳細を編集…」を選び、「リンクされた作業」に Issue を追加してください。ワークスペースのターミナルからも追加できます。

```sh
orca reference add <Issue の URL> --worktree current
```

### GitHub で PR に関連付けた Issue

PR ページの「Development」欄に出るものです。PR の説明に `Closes #3` のように書くか、「Development」欄で Issue を選ぶと関連付けられます。

デフォルトブランチ以外に向けた PR では、GitHub が `Closes` などのキーワードを無視します。「Development」欄で選んでください。

## 必要なもの

- macOS
- Orca 1.4.324 以降
- [GitHub CLI](https://cli.github.com/)（`gh auth login` でログイン済みであること）

## インストール

Orca の「設定」→「プラグイン」で「GitHub Links」を検索し、「インストール」を押します。[公開ページ](https://orca.dev/plugins/windhorn.github-links?catalog=community)から Orca を開いて入れることもできます。

ターミナルからも入れられます。最初の実行では、プラグインに許可する内容と、承認して入れるためのコマンドが表示されます。

```sh
orca plugin install windhorn.github-links
```

## 制限

- 表示する PR は、ワークスペースで今チェックアウトしているブランチのものだけです。
- 表示する Issue は GitHub のものだけです。GitLab、Linear、Jira の Issue は、ワークスペースにリンクしても表示しません。
- SSH 接続先など、別のマシンにあるワークスペースには対応していません。

## 開発

```sh
orca plugin test .         # テスト（GitHub には接続しません）
orca plugin dev watch .    # このフォルダを Orca に読み込み、ログを表示する。Ctrl-C で外れる
```

### 新しい版を公開する

`orca-plugin.json` の `version` を上げて `main` に入れ、そのコミットに同じ番号のタグを付けます。

```sh
git tag -a v0.5.0 -m v0.5.0 && git push origin v0.5.0
```

Orca のプラグイン一覧は 30 分ごとに新しいタグを調べて更新されます。結果と、載らないときの理由は[掲載状況のページ](https://orca.dev/plugins/windhorn/orca-github-links)でわかります。一度載った版は差し替えられないので、直すときも番号を上げてください。
