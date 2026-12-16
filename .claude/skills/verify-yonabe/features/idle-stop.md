# 無人での完走と自動停止

## Sub-features
- ブラウザを閉じてもターンが進む
- 動いているターンが無ければ、最後に確かめたターンから15分で、保存して止まる

## How to get to it (user POV)
長いターンを送って、ブラウザを閉じる。

## Driving it with scripts/cloud.sh
1. `scripts/cloud.sh new && scripts/cloud.sh send '<2分以上かかる文。終わりにファイルへ時刻を書かせる>'`
2. `scripts/cloud.sh close` の時刻を控える
3. `scripts/cf-instance.sh` だけを30秒おきに見る。`running` が 0 になった時刻を控える
4. `scripts/cloud.sh start` で戻し、ファイルの時刻が、閉じた後まで続いていることを見る。`status` の `log` に `"reason":"idle"` がある

## Gotchas
- ターンの有無は1分ごとに見る。止まる時刻は、ターンの終わりから15分と、前後1〜2分の幅がある
- 画面を開いたままでも延びない。延びるのはターンが動いているときだけ
