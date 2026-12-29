#!/usr/bin/env node
/**
 * WoW Private VPN - Discord 通知スリム化ホット適用スクリプト (方針A)
 *
 * 稼働中の東京・オレゴンサーバーへ JIT-SSH 経由で以下を無停止反映します:
 * 1. vpn-metric-collector.sh: メトリクス保持期間を 48h → 7日間に拡張
 * 2. vpn-alert-check.sh: 5分ごとにバックボーン断 (HS > 300s) / 高負荷 (80%+) を即時通知 (6h クールダウン + 復旧通知)
 * 3. vpn-reporter.sh: 週1回 (月曜 00:30 JST / 日曜 15:30 UTC) の 1行要約テキスト送信へ圧縮
 */

import { runJitSshCommand } from "./lib/jit-ssh.mjs";

const servers = [
    { name: "wow-vpn-tokyo", region: "ap-northeast-1", label: "東京ゲートウェイ (入口)" },
    { name: "wow-vpn-uswest2", region: "us-west-2", label: "オレゴンサーバー (出口)" }
];

const remoteScript = String.raw`#!/bin/bash
set -e

# 既存 crontab の vpn-reporter.sh 行から引数をそのまま抽出 (Webhook URL をコード内に持たない)
ORIG_LINE=$(sudo crontab -l 2>/dev/null | grep 'vpn-reporter.sh' | head -n 1 || true)
if [ -z "$ORIG_LINE" ]; then
    echo "ERROR: vpn-reporter.sh line not found in root crontab"
    exit 1
fi

ARGS_STR=$(echo "$ORIG_LINE" | sed -E 's|^.* /usr/local/bin/vpn-reporter\.sh ||')
eval "set -- $ARGS_STR"
WEBHOOK_URL="$1"
GATEWAY_NAME="$2"
GATEWAY_ROLE="$3"
USER_COUNT="$4"
BACKBONE_NAME="$5"
BACKBONE_PUBKEY="$6"

# 1. メトリクス保持期間を 7日 (604800s) に拡張
sudo sed -i 's/172800/604800/g' /usr/local/bin/vpn-metric-collector.sh
sudo chmod +x /usr/local/bin/vpn-metric-collector.sh

# 2. 異常時即時アラート監視スクリプト (/usr/local/bin/vpn-alert-check.sh)
sudo tee /usr/local/bin/vpn-alert-check.sh >/dev/null <<'ALERT_EOF'
#!/bin/bash
WEBHOOK_URL="$1"
GATEWAY_NAME="$2"
BACKBONE_PUBKEY="$3"

if [ -z "$WEBHOOK_URL" ]; then exit 0; fi

SHORT_NAME="VPN"
case "$GATEWAY_NAME" in
    *Tokyo*) SHORT_NAME="Tokyo" ;;
    *Oregon*) SHORT_NAME="Oregon" ;;
esac

NOW=$(date +%s)
COOLDOWN=21600
STATE_FILE="/var/run/vpn-alert-state"
touch "$STATE_FILE"

send_discord() {
    local msg="$1"
    local payload
    payload=$(jq -n --arg content "$msg" '{content: $content}')
    curl -s -H "Content-Type: application/json" -X POST -d "$payload" "$WEBHOOK_URL" >/dev/null || true
}

check_condition() {
    local key="$1"
    local is_bad="$2"
    local alert_msg="$3"
    local recover_msg="$4"

    local prev_ts
    prev_ts=$(awk -F'=' -v k="$key" '$1==k {print $2}' "$STATE_FILE" | tail -n 1)

    if [ "$is_bad" = "1" ]; then
        if [ -z "$prev_ts" ] || [ $(( NOW - prev_ts )) -ge "$COOLDOWN" ]; then
            send_discord "$alert_msg"
            grep -v "^$key=" "$STATE_FILE" > "$STATE_FILE.tmp" 2>/dev/null || true
            echo "$key=$NOW" >> "$STATE_FILE.tmp"
            mv "$STATE_FILE.tmp" "$STATE_FILE"
        fi
    else
        if [ -n "$prev_ts" ]; then
            send_discord "$recover_msg"
            grep -v "^$key=" "$STATE_FILE" > "$STATE_FILE.tmp" 2>/dev/null || true
            mv "$STATE_FILE.tmp" "$STATE_FILE"
        fi
    fi
}

if [ -n "$BACKBONE_PUBKEY" ]; then
    HS_TS=$(wg show wg0 dump 2>/dev/null | awk -v pk="$BACKBONE_PUBKEY" '$1==pk {print $5}')
    BB_BAD=0
    BB_DETAIL=""
    if [ -z "$HS_TS" ] || [ "$HS_TS" -eq 0 ]; then
        BB_BAD=1
        BB_DETAIL="未接続"
    else
        DIFF=$(( NOW - HS_TS ))
        if [ "$DIFF" -gt 300 ]; then
            BB_BAD=1
            BB_DETAIL="最終接続 ${"$"}{DIFF}秒前"
        fi
    fi
    check_condition "bb_down" "$BB_BAD" \
        "🔴 [$SHORT_NAME] バックボーン断検知 ($BB_DETAIL)" \
        "🟢 [$SHORT_NAME] バックボーン復旧"
fi

RES_CONFIRM=2
if [ -f /var/log/vpn-metrics.log ]; then
    LAST_LINE=$(tail -n 1 /var/log/vpn-metrics.log)
    if [ -n "$LAST_LINE" ]; then
        read -r _ _ CPU MEM DISK <<< "$LAST_LINE"
        RES_BAD=$(awk -v c="$CPU" -v m="$MEM" -v d="$DISK" 'BEGIN {if (c>=80 || m>=80 || d>=80) print 1; else print 0}')
        RES_COUNT=$(awk -F'=' '$1=="res_high_count" {print $2}' "$STATE_FILE" | tail -n 1)
        if [ -z "$RES_COUNT" ]; then RES_COUNT=0; fi

        if [ "$RES_BAD" = "1" ]; then
            RES_COUNT=$(( RES_COUNT + 1 ))
            grep -v "^res_high_count=" "$STATE_FILE" > "$STATE_FILE.tmp" 2>/dev/null || true
            echo "res_high_count=$RES_COUNT" >> "$STATE_FILE.tmp"
            mv "$STATE_FILE.tmp" "$STATE_FILE"

            if [ "$RES_COUNT" -ge "$RES_CONFIRM" ]; then
                check_condition "res_high" "1" \
                    "🟠 [$SHORT_NAME] 高負荷継続検知 (${"$"}{RES_COUNT}回連続) | CPU ${"$"}{CPU}% / MEM ${"$"}{MEM}% / Disk ${"$"}{DISK}%" \
                    "🟢 [$SHORT_NAME] リソース正常化 | CPU ${"$"}{CPU}% / MEM ${"$"}{MEM}% / Disk ${"$"}{DISK}%"
            fi
        else
            grep -v "^res_high_count=" "$STATE_FILE" > "$STATE_FILE.tmp" 2>/dev/null || true
            mv "$STATE_FILE.tmp" "$STATE_FILE"
            check_condition "res_high" "0" "" \
                "🟢 [$SHORT_NAME] リソース正常化 | CPU ${"$"}{CPU}% / MEM ${"$"}{MEM}% / Disk ${"$"}{DISK}%"
        fi
    fi
fi
ALERT_EOF
sudo chmod +x /usr/local/bin/vpn-alert-check.sh

# 3. 週次 1行要約レポートスクリプト (/usr/local/bin/vpn-reporter.sh)
sudo tee /usr/local/bin/vpn-reporter.sh >/dev/null <<'REPORTER_EOF'
#!/bin/bash
WEBHOOK_URL="$1"
GATEWAY_NAME="$2"
GATEWAY_ROLE="$3"
USER_COUNT="$4"
BACKBONE_NAME="$5"
BACKBONE_PUBKEY="$6"

if [ -z "$WEBHOOK_URL" ]; then exit 0; fi

WG_STATUS=$(wg show wg0 dump 2>/dev/null || true)
if [ -z "$WG_STATUS" ]; then exit 0; fi

SHORT_NAME="VPN"
case "$GATEWAY_NAME" in
    *Tokyo*) SHORT_NAME="Tokyo" ;;
    *Oregon*) SHORT_NAME="Oregon" ;;
esac

CURRENT_EPOCH=$(date +%s)
SINCE_7D=$(( CURRENT_EPOCH - 604800 ))

PEAK_STR="Peak N/A"
if [ -f /var/log/vpn-metrics.log ]; then
    PEAK_STR=$(awk -v since="$SINCE_7D" '
        $1 >= since {
            count++
            if (count == 1 || $3 > cpu_max) cpu_max = $3
            if (count == 1 || $4 > mem_max) mem_max = $4
            if (count == 1 || $5 > disk_max) disk_max = $5
        }
        END {
            if (count > 0) {
                printf "Peak CPU %.0f%% / MEM %.0f%% / Disk %d%%", cpu_max, mem_max, disk_max
            } else {
                printf "Peak N/A"
            }
        }
    ' /var/log/vpn-metrics.log 2>/dev/null)
fi

BB_STR=""
BB_OK=1
TOTAL_USERS=0
ACTIVE_USERS_7D=0
ONLINE_USERS=0

while IFS=$'\t' read -r pubkey psk endpoint allowed_ips latest_handshake transfer_rx transfer_tx keepalive; do
    if [ -z "$pubkey" ]; then continue; fi
    RX_MB=$(( transfer_rx / 1024 / 1024 ))
    TX_MB=$(( transfer_tx / 1024 / 1024 ))

    if [ -n "$BACKBONE_PUBKEY" ] && [ "$pubkey" = "$BACKBONE_PUBKEY" ]; then
        if [ "$latest_handshake" -gt 0 ]; then
            DIFF=$(( CURRENT_EPOCH - latest_handshake ))
            if [ "$DIFF" -gt 300 ]; then BB_OK=0; fi
            if [ "$DIFF" -lt 60 ]; then
                HS_STR="${"$"}{DIFF}s"
            elif [ "$DIFF" -lt 3600 ]; then
                HS_STR="$(( DIFF / 60 ))m"
            else
                HS_STR="$(( DIFF / 3600 ))h"
            fi
        else
            BB_OK=0
            HS_STR="未接続"
        fi
        BB_STR="BB: Rx ${"$"}{RX_MB}MB / Tx ${"$"}{TX_MB}MB (HS $HS_STR)"
    else
        TOTAL_USERS=$(( TOTAL_USERS + 1 ))
        if [ "$latest_handshake" -gt 0 ]; then
            DIFF=$(( CURRENT_EPOCH - latest_handshake ))
            if [ "$DIFF" -le 604800 ]; then
                ACTIVE_USERS_7D=$(( ACTIVE_USERS_7D + 1 ))
            fi
            if [ "$DIFF" -lt 180 ]; then
                ONLINE_USERS=$(( ONLINE_USERS + 1 ))
            fi
        fi
    fi
done < <(echo "$WG_STATUS" | tail -n +2)

ICON="🟢"
if [ "$BB_OK" -eq 0 ]; then ICON="🔴"; fi

MSG="$ICON [$SHORT_NAME]"
if [ "$GATEWAY_ROLE" = "entry" ]; then
    MSG="$MSG 7d: ${"$"}{ACTIVE_USERS_7D}名 / Online: ${"$"}{ONLINE_USERS} (登録${"$"}{TOTAL_USERS}名)"
fi
if [ -n "$BB_STR" ]; then
    MSG="$MSG | $BB_STR"
fi
MSG="$MSG | $PEAK_STR"

JSON_PAYLOAD=$(jq -n --arg content "$MSG" '{content: $content}')
curl -s -H "Content-Type: application/json" -X POST -d "$JSON_PAYLOAD" "$WEBHOOK_URL" >/dev/null || true
REPORTER_EOF
sudo chmod +x /usr/local/bin/vpn-reporter.sh

# 4. 構文チェック
sudo bash -n /usr/local/bin/vpn-metric-collector.sh
sudo bash -n /usr/local/bin/vpn-alert-check.sh
sudo bash -n /usr/local/bin/vpn-reporter.sh

# 5. root crontab の更新 (Webhook URL をログ出力せずに安全に置換)
sudo crontab -l 2>/dev/null | grep -v -E 'vpn-metric-collector\.sh|vpn-alert-check\.sh|vpn-reporter\.sh' > /tmp/crontab.tmp || true
echo "*/5 * * * * /usr/local/bin/vpn-metric-collector.sh" >> /tmp/crontab.tmp
echo "*/5 * * * * /usr/local/bin/vpn-alert-check.sh '$WEBHOOK_URL' '$GATEWAY_NAME' '$BACKBONE_PUBKEY'" >> /tmp/crontab.tmp
echo "30 15 * * 0 /usr/local/bin/vpn-reporter.sh '$WEBHOOK_URL' '$GATEWAY_NAME' '$GATEWAY_ROLE' '$USER_COUNT' '$BACKBONE_NAME' '$BACKBONE_PUBKEY'" >> /tmp/crontab.tmp
sudo crontab /tmp/crontab.tmp
rm -f /tmp/crontab.tmp

echo "OK: updated scripts & crontab (role=$GATEWAY_ROLE)"
sudo crontab -l | sed -E 's|https://discord\.com/api/webhooks/[^'"'"' ]+|https://discord.com/api/webhooks/***REDACTED***|g'
`;

console.log("=== Discord 通知スリム化 (方針A: 異常即時 + 週1要約) ホット適用 ===");

for (const s of servers) {
    console.log(`\n==> ${s.label} [${s.name} / ${s.region}] へ適用中...`);
    try {
        const out = runJitSshCommand(s.name, s.region, remoteScript);
        console.log(out);
    } catch (err) {
        console.error(`❌ ${s.name} の更新に失敗しました:`, err.message);
        process.exitCode = 1;
    }
}
