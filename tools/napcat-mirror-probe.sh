#!/usr/bin/env bash
# NapCat 社区镜像可用性探测：官方 mlikiowa/napcat-docker 已于 2026-11 下架。
# 逐个候选副本判断「索引 -> amd64 子清单 -> 可服务」，任一成功即输出该 baseImage 并以 0 退出。
# 用法：bash tools/napcat-mirror-probe.sh [额外候选，空格分隔]
set -u

CANDIDATES=(
    "fanstudio2077/napcat-docker"
    "superen7527/napcat-docker"
    "sevennine233/napcat-docker"
    "thanatos79/napcat-docker"
)
[ $# -gt 0 ] && CANDIDATES+=("$@")

ACCEPT_FULL="application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.index.v1+json"

hub_token() {
    curl -s --max-time 30 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$1:pull" \
        | node -p "try{JSON.parse(require('fs').readFileSync(0,'utf8')).token||''}catch{''}"
}

# 返回 0 并 echo "host repo amd64digest" 表示该源可完整服务此副本
probe_repo_on_host() {
    local repo="$1" host="$2"
    local tok=""
    case "$host" in
        registry-1.docker.io) tok=$(hub_token "$repo") ;;
        docker.1ms.run) tok=$(curl -s --max-time 30 "https://docker.1ms.run/openapi/v1/auth/token?scope=repository:${repo}:pull&service=docker.1ms.run" | node -p "try{JSON.parse(require('fs').readFileSync(0,'utf8')).access_token||''}catch{''}") ;;
        dockerproxy.net) tok="" ;;
        *) return 1 ;;
    esac
    local authArgs=()
    [ -n "$tok" ] && authArgs=(-H "Authorization: Bearer $tok")

    local tmp=".probe-tmp.json"
    curl -sL --max-time 40 "${authArgs[@]}" -H "Accept: $ACCEPT_FULL" -o "$tmp" \
        "https://$host/v2/$repo/manifests/latest" || { rm -f "$tmp"; return 1; }
    local amd
    amd=$(node -e "try{const j=JSON.parse(require('fs').readFileSync('$tmp','utf8'));const m=(j.manifests||[]).find(m=>m.platform&&m.platform.architecture==='amd64'&&m.platform.os==='linux');console.log(m?m.digest:'')}catch{console.log('')}")
    [ -n "$amd" ] || { rm -f "$tmp"; return 1; }
    local d="${amd#sha256:}"
    curl -sL --max-time 40 "${authArgs[@]}" -H "Accept: $ACCEPT_FULL" -o "$tmp" \
        "https://$host/v2/$repo/manifests/$d" || { rm -f "$tmp"; return 1; }
    node -e "try{const j=JSON.parse(require('fs').readFileSync('$tmp','utf8'));if(!j.config||!(j.layers||[]).length)process.exit(1)}catch{process.exit(1)}" || { rm -f "$tmp"; return 1; }
    rm -f "$tmp"
    echo "$host $repo $amd"
    return 0
}

for repo in "${CANDIDATES[@]}"; do
    for host in registry-1.docker.io docker.1ms.run dockerproxy.net; do
        if result=$(probe_repo_on_host "$repo" "$host"); then
            echo "FOUND $result"
            exit 0
        fi
    done
done
echo "NONE"
exit 1
