#!/usr/bin/env bash
# NapCat 底包手动组装器（docker pull 卡死时的兜底）：
# 逐 blob 断点续传下载 fanstudio2077/napcat-docker:latest (linux/amd64)，
# 组装 OCI layout 后 docker load 并构建最终镜像。
# 用法：bash tools/napcat-oci-pull.sh [最终镜像名，默认 qqfarm-napcat:latest]
set -u
FINAL_IMAGE="${1:-qqfarm-napcat:latest}"
BASE_IMAGE="qqfarm-napcat-base:latest"
REPO="fanstudio2077/napcat-docker"
TAG="latest"

REPO_ROOT="$(cd "$(dirname -- "$0")/.." && pwd -P)"
CACHE="$REPO_ROOT/napcat/.oci-cache"
mkdir -p "$CACHE/blobs/sha256"
cd "$CACHE" || exit 1

log() { echo "[$(date '+%H:%M:%S')] $*"; }

HUB_TOKEN=$(curl -s --max-time 30 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${REPO}:pull" | node -p "try{JSON.parse(require('fs').readFileSync(0,'utf8')).token||''}catch{''}")
[ -n "$HUB_TOKEN" ] || { log "FATAL: Hub 令牌获取失败"; exit 1; }

ACCEPT="application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.index.v1+json"

# manifest 获取（注意：digest 必须 sha256: 前缀；dockerproxy/origin 均要求前缀）
fetch_manifest() { # $1=host $2=ref $3=out
    local h="$1" ref="$2" out="$3" authArgs=()
    if [ "$h" = "registry-1.docker.io" ]; then authArgs=(-H "Authorization: Bearer $HUB_TOKEN"); fi
    curl -sL --max-time 60 "${authArgs[@]}" -H "Accept: $ACCEPT" -o "$out" "https://$h/v2/$REPO/manifests/$ref"
    [ -s "$out" ] || return 1
    node -e "try{const j=JSON.parse(require('fs').readFileSync('$out','utf8'));process.exit(j.errors?1:0)}catch{process.exit(1)}"
}

blob_url() { echo "https://$1/v2/$REPO/blobs/$2"; }

# 分块下载：单连接限速/截断时，用 1ms.run 的 Range + 多连接并行分块
chunked_download() { # $1=digest(含sha256:) $2=size $3=file
    local digest="$1" size="$2" f="$3"
    local CH=16777216
    local start=0
    [ -f "$f" ] && start=$(stat -c %s "$f" 2>/dev/null || echo 0)
    local MS_TOKEN_LOCAL
    MS_TOKEN_LOCAL=$(curl -s --max-time 30 "https://docker.1ms.run/openapi/v1/auth/token?scope=repository:${REPO}:pull&service=docker.1ms.run" | node -p "try{JSON.parse(require('fs').readFileSync(0,'utf8')).access_token||''}catch{''}")
    [ -n "$MS_TOKEN_LOCAL" ] || { log "    FATAL: 1ms.run 令牌获取失败"; return 1; }
    local chunkDir="$f.chunks"
    mkdir -p "$chunkDir"
    # 生成分块清单（从 start 到 size）
    node -e "
const start=Number(process.argv[1]),size=Number(process.argv[2]),CH=Number(process.argv[3]);
const out=[];
for(let s=start;s<size;s+=CH){const e=Math.min(s+CH-1,size-1);out.push(s+'-'+e)}
console.log(out.join('\n'));
" "$start" "$size" "$CH" > "$chunkDir/ranges.txt"
    local total
    total=$(wc -l < "$chunkDir/ranges.txt")
    log "    并行分块下载剩余 $(( (size-start)/1048576 )) MB（$total 块 × $((CH/1048576)) MB，1ms.run）"
    local i=0
    local pids=()
    while IFS= read -r rng; do
        i=$((i+1))
        (
            local_try=0
            local want
            want=$(node -e "const [s,e]=process.argv.slice(1).join('-').split('-').map(Number);console.log(e-s+1)" "$rng")
            local pf="$chunkDir/part.$i"
            local local_try=0
            while [ $local_try -lt 10 ]; do
                local_try=$((local_try+1))
                local got=0
                [ -f "$pf" ] && got=$(stat -c %s "$pf" 2>/dev/null || echo 0)
                [ "$got" = "$want" ] && break
                local s0 e0 s1
                s0=$(node -e "console.log(process.argv[1].split('-')[0])" "$rng")
                e0=$(node -e "console.log(process.argv[1].split('-')[1])" "$rng")
                s1=$((s0 + got))
                if [ "$s1" -gt "$e0" ]; then break; fi
                if [ "$got" -gt 0 ]; then
                    curl -fL --max-time 600 --connect-timeout 30 \
                        -H "Authorization: Bearer $MS_TOKEN_LOCAL" \
                        -r "$((s0+got))-$e0" -o "$pf.append" \
                        "https://docker.1ms.run/v2/$REPO/blobs/$digest" 2>>curl.err
                    local agot
                    agot=$(stat -c %s "$pf.append" 2>/dev/null || echo 0)
                    if [ "$agot" -gt 0 ] && [ "$agot" -eq $((want-got)) ]; then
                        cat "$pf.append" >> "$pf"
                    elif [ "$agot" -eq "$want" ]; then
                        mv -f "$pf.append" "$pf"
                    fi
                    rm -f "$pf.append"
                else
                    curl -fL --max-time 600 --connect-timeout 30 \
                        -H "Authorization: Bearer $MS_TOKEN_LOCAL" \
                        -r "$s0-$e0" -o "$pf" \
                        "https://docker.1ms.run/v2/$REPO/blobs/$digest" 2>>curl.err
                    got=$(stat -c %s "$pf" 2>/dev/null || echo 0)
                    if [ "$got" -gt "$want" ]; then rm -f "$pf"; fi
                fi
                got=$(stat -c %s "$pf" 2>/dev/null || echo 0)
                [ "$got" = "$want" ] && break
                sleep 2
            done
            got=$(stat -c %s "$pf" 2>/dev/null || echo 0)
            [ "$got" = "$want" ] || { echo "CHUNK-FAIL $i" >> "$chunkDir/fails"; }
        ) &
        pids+=($!)
        if [ ${#pids[@]} -ge 6 ]; then wait "${pids[0]}" 2>/dev/null; pids=("${pids[@]:1}"); fi
    done < "$chunkDir/ranges.txt"
    wait 2>/dev/null
    if [ -f "$chunkDir/fails" ]; then
        log "    FATAL: 并行分块存在失败块（进度已保留，重跑将从断点继续）"
        return 1
    fi
    # 组装：base(0..start) + chunks(顺序)
    node -e "
const fs=require('fs');
const base=fs.existsSync(process.argv[1])?fs.readFileSync(process.argv[1]):Buffer.alloc(0);
const lines=fs.readFileSync(process.argv[2],'utf8').trim().split('\n');
const parts=lines.map((r,i)=>fs.readFileSync(process.argv[3]+'/part.'+(i+1)));
const buf=Buffer.concat([base,...parts]);
fs.writeFileSync(process.argv[1],buf);
console.log('    组装完成：'+buf.length+' 字节');
" "$f" "$chunkDir/ranges.txt" "$chunkDir" || { rm -rf "$chunkDir"; return 1; }
    rm -rf "$chunkDir"
    return 0
}

# 索引（tag 解析）
fetch_manifest "dockerproxy.net" "$TAG" "index.json" || fetch_manifest "registry-1.docker.io" "$TAG" "index.json" || { log "FATAL: 索引获取失败"; exit 1; }
AMD=$(node -e "const j=JSON.parse(require('fs').readFileSync('index.json','utf8'));const m=(j.manifests||[]).find(m=>m.platform&&m.platform.architecture==='amd64'&&m.platform.os==='linux');if(!m){console.error('FATAL: 无 amd64');process.exit(1)}console.log(m.digest)")
[ -n "$AMD" ] || exit 1
log "amd64 子清单: $AMD"

fetch_manifest "dockerproxy.net" "$AMD" "manifest.json" || fetch_manifest "registry-1.docker.io" "$AMD" "manifest.json" || { log "FATAL: 子清单获取失败"; exit 1; }

node -e "
const j=JSON.parse(require('fs').readFileSync('manifest.json','utf8'));
const out=[{d:j.config.digest,s:j.config.size}];
for(const l of (j.layers||[])) out.push({d:l.digest,s:l.size});
out.forEach((b,i)=>console.log(b.d+'\t'+b.s));
" > blobs.txt
TOTAL=$(wc -l < blobs.txt)
log "共 $TOTAL 个 blob 待下载"

idx=0
while IFS=$'\t' read -r digest size; do
    idx=$((idx+1))
    f="blobs/sha256/${digest#sha256:}"
    cur=0; [ -f "$f" ] && cur=$(stat -c %s "$f" 2>/dev/null || echo 0)
    if [ "$cur" = "$size" ]; then log "($idx/$TOTAL) ${digest#sha256:} 已完整，跳过"; continue; fi
    log "($idx/$TOTAL) ${digest#sha256:}（$((size/1048576)) MB，已有 $((cur/1048576)) MB）"
    ok=0
    for attempt in 1 2 3 4; do
        case $(( (attempt-1) % 2 )) in
            0) h="dockerproxy.net"; authArgs=();;
            1) h="registry-1.docker.io"; authArgs=(-H "Authorization: Bearer $HUB_TOKEN");;
        esac
        curl -fL -C - --max-time 1200 --connect-timeout 30 "${authArgs[@]}" -o "$f" "$(blob_url "$h" "$digest")" 2>>curl.err && true
        cur=0; [ -f "$f" ] && cur=$(stat -c %s "$f" 2>/dev/null || echo 0)
        [ "$cur" = "$size" ] && { ok=1; break; }
        log "  第 $attempt 次未完成（$((cur/1048576))/$((size/1048576)) MB），换源续传"
        sleep 3
    done
    if [ "$ok" = "0" ]; then
        log "  常规拉取受阻，改用分块 Range 下载（registry-1）..."
        chunked_download "$digest" "$size" "$f" && ok=1
        cur=0; [ -f "$f" ] && cur=$(stat -c %s "$f" 2>/dev/null || echo 0)
        [ "$cur" = "$size" ] && ok=1
    fi
    [ "$ok" = "1" ] || { log "FATAL: blob ${digest#sha256:} 下载失败"; exit 1; }
    actual=$(sha256sum "$f" | cut -d' ' -f1)
    [ "$actual" = "${digest#sha256:}" ] || { log "FATAL: 校验失败 $digest"; exit 1; }
    log "($idx/$TOTAL) ${digest#sha256:} 完成且校验通过"
done < blobs.txt


# ---- docker-archive 组装（docker load 兼容格式）----
CONFIG_DIGEST=$(node -e "const j=JSON.parse(require('fs').readFileSync('manifest.json','utf8'));console.log(j.config.digest)")
CONFIG_FILE="config-${CONFIG_DIGEST#sha256:}.json"
cp "blobs/sha256/${CONFIG_DIGEST#sha256:}" "$CONFIG_FILE"
i=0
LAYER_FILES=""
LAYERS_JSON=""
tail -n +2 blobs.txt | while IFS=$'\t' read -r digest size; do
    i=$((i+1))
    lf="layer-$(printf '%02d' $i).tar.gz"
    cp "blobs/sha256/${digest#sha256:}" "$lf"
done
node -e "
const fs=require('fs');
const lines=fs.readFileSync('blobs.txt','utf8').trim().split('\n').slice(1);
const layers=lines.map((l,i)=>'layer-'+String(i+1).padStart(2,'0')+'.tar.gz');
fs.writeFileSync('manifest.json', JSON.stringify([{Config:'$CONFIG_FILE',RepoTags:['$BASE_IMAGE'],Layers:layers}]));
"
LAYER_LIST=$(node -e "const fs=require('fs');const lines=fs.readFileSync('blobs.txt','utf8').trim().split('\n').slice(1);console.log(lines.map((l,i)=>'layer-'+String(i+1).padStart(2,'0')+'.tar.gz').join(' '))")
log "docker-archive 打包完成，docker load ..."
tar -cf napcat-base.tar manifest.json "$CONFIG_FILE" $LAYER_LIST
docker load -i napcat-base.tar || { log "FATAL: docker load 失败"; exit 1; }
docker image inspect "$BASE_IMAGE" --format '{{.Id}}' || { log "FATAL: 底包镜像不存在"; exit 1; }
log "底包就绪：$BASE_IMAGE"

cd "$REPO_ROOT" || exit 1
docker build --build-arg NAPCAT_IMAGE="$BASE_IMAGE" -f napcat/Dockerfile -t "$FINAL_IMAGE" . || { log "FATAL: 构建失败"; exit 1; }
log "ALL-DONE $FINAL_IMAGE 构建成功"
