#!/usr/bin/env bash
# 一行装好 Biscuit（桌面版 + 终端版），不用 sudo、不用 Python：
#
#   curl -fsSL https://raw.githubusercontent.com/feiyuzeng2006/Biscuit/main/get.sh | bash
#
# 装的是 Releases 里最新的 AppImage：不挂载，解开放进用户目录，所以也不要 libfuse2；
# 包里自带的后端就是完整的终端版 feiyu。再跑一遍就是升级。
# 已经有 AppImage 文件（比如在别的机器上下好拷过来）：bash get.sh Biscuit-x.y.z.AppImage <官方 SHA256>
set -euo pipefail

REPO=feiyuzeng2006/Biscuit
RELEASES="https://github.com/$REPO/releases"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
BASE="$DATA/feiyu-desktop"
BIN="$HOME/.local/bin"
MARK='# 由 feiyu 的 get.sh 安装'
PATH_MARK='# 由 feiyu 的 get.sh 加：让终端找得到 ~/.local/bin 里的命令'

say()  { printf '\033[38;2;150;103;74m▸\033[0m %s\n' "$1"; }
warn() { printf '\033[38;2;168;132;60m!\033[0m %s\n' "$1" >&2; }
die()  { printf '\033[38;2;176;87;78m✗\033[0m %s\n' "$1" >&2; exit 1; }
has()  { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'HELP'
用法: get.sh [AppImage 文件 官方SHA256]

不给文件就读取 GitHub Releases 的官方 SHA256SUMS，按配置的镜像顺序下载，最后尝试 GitHub。
BISCUIT_UPDATE_MIRROR 接受逗号或空格分隔的 HTTPS 下载基址。设为 gh-proxy 可选用第三方免费镜像 gh-proxy.com。
程序装进 ~/.local/share/feiyu-desktop，
feiyu（终端版）和 feiyu-desktop（桌面版）两个命令放在 ~/.local/bin，应用菜单里叫 Biscuit。
不用 sudo。~/.local/bin 不在 PATH 里的话，往 ~/.bashrc（zsh 是 ~/.zshrc，fish 是
~/.config/fish/conf.d/feiyu.fish）加一行，新开的终端就找得到 feiyu；不想改就设 FEIYU_NO_MODIFY_PATH=1。
模型、key 和对话记录在 ~/.config/feiyu 和 ~/.local/state/feiyu，重装、升级都不动它们。
HELP
}

fetch() {
  if has curl; then
    curl -qfsSL --proto '=https' --proto-redir '=https' --max-redirs 5 \
      --connect-timeout 5 --max-time 12 "$1"
  else
    timeout 12 wget --no-config -q --https-only --tries=1 --timeout=5 --max-redirect=5 -O - "$1"
  fi
}

download() {
  local url=$1 file=$2 connect=$3
  if has curl; then
    curl -qfsSL --proto '=https' --proto-redir '=https' --max-redirs 5 \
      --connect-timeout "$connect" --speed-limit 1024 --speed-time 12 \
      --max-time 900 --max-filesize 1073741824 -o "$file" "$url"
  else
    timeout 900 wget --no-config -q --https-only --tries=1 --dns-timeout="$connect" \
      --connect-timeout="$connect" --read-timeout=12 --max-redirect=5 -O "$file" "$url"
  fi
}

verify_sha256() {
  local actual
  actual=$(sha256sum < "$1") || return 1
  [[ ${actual%% *} == "$2" ]]
}

download_latest() {
  local image=$1 manifest line digest='' asset='' tag base url connect
  local pattern='^([0-9a-f]{64})[[:space:]]+\*?((Biscuit|Feiyu)-(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.AppImage)$'
  manifest=$(fetch "$RELEASES/latest/download/SHA256SUMS" 2>/dev/null) \
    || die '获取官方 SHA256SUMS 失败。也可以在其他设备上下载 AppImage 和官方校验值，再离线安装。'
  while IFS= read -r line; do
    if [[ ${line%$'\r'} =~ $pattern ]]; then
      [ -z "$asset" ] || die '官方 SHA256SUMS 中有多个 AppImage，无法确定安装包'
      digest=${BASH_REMATCH[1]}
      asset=${BASH_REMATCH[2]}
      tag="desktop-v${BASH_REMATCH[4]}.${BASH_REMATCH[5]}.${BASH_REMATCH[6]}"
    fi
  done <<< "$manifest"
  [ -n "$asset" ] || die '官方 SHA256SUMS 中没有可用的 AppImage 校验值'

  local mirror_list=${BISCUIT_UPDATE_MIRROR:-} bad_digest=0
  local -a mirrors
  mirror_list=${mirror_list//,/ }
  mirror_list=${mirror_list//$'\n'/ }
  read -r -a mirrors <<< "$mirror_list"
  local official="$RELEASES/download"
  say "下载 $asset 并校验 SHA256"
  for base in "${mirrors[@]}" "$official"; do
    if [ "$base" = gh-proxy ]; then base="https://gh-proxy.com/$official"; fi
    [[ $base =~ ^https://[^/@?#]+(/[^?#]*)?$ ]] || continue
    while [[ $base == */ ]]; do base=${base%/}; done
    url="$base/$tag/$asset"
    connect=5
    [ "$base" != "$official" ] || connect=10
    if download "$url" "$image" "$connect" 2>/dev/null; then
      if verify_sha256 "$image" "$digest"; then return 0; fi
      bad_digest=1
    fi
    rm -f -- "$image"
  done
  [ "$bad_digest" = 0 ] || die '安装包 SHA256 校验失败，没有可用的已验证下载'
  die '下载源连接失败或传输中断，请稍后重试'
}

write_shim() {
  printf '#!/usr/bin/env bash\n%s\nexec %q "$@"\n' "$MARK" "$2" > "$1.tmp"
  chmod +x "$1.tmp"
  mv -f -- "$1.tmp" "$1"
}

# 脚本是个子进程，改不了跑它的那个终端的 PATH；而 Ubuntu 只在登录时、而且 ~/.local/bin 那时已经在的情况下
# 才把它加进 PATH，新装的机器上要等下一次登录。所以写进登录 shell 的配置，新开的终端窗口就找得到了。
add_to_path() {
  if [ "${FEIYU_NO_MODIFY_PATH:-}" = 1 ]; then
    return 1
  fi
  local shell=${SHELL##*/} rc line
  case "$shell" in
    zsh) rc="${ZDOTDIR:-$HOME}/.zshrc" ;;
    fish) rc="$HOME/.config/fish/conf.d/feiyu.fish" ;;
    bash|'') rc="$HOME/.bashrc" ;;
    *) rc="$HOME/.profile" ;;
  esac
  if [ "$shell" = fish ]; then
    line='contains -- $HOME/.local/bin $PATH; or set -gx PATH $HOME/.local/bin $PATH'
  else
    line='case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac'
  fi
  if ! grep -qF -- "$PATH_MARK" "$rc" 2>/dev/null; then
    mkdir -p -- "$(dirname -- "$rc")" || return 1
    printf '\n%s\n%s\n' "$PATH_MARK" "$line" >> "$rc" || return 1
  fi
  printf '%s' "$rc"
}

main() {
  case "${1:-}" in
    -h|--help) usage; return 0 ;;
    -*) die "未知参数：$1（bash get.sh --help 看用法）" ;;
  esac
  [ "$(uname -s)" = Linux ] || die "此脚本适用于 Linux。Windows 请下载 .exe 安装包：https://github.com/$REPO/releases/latest"
  case "$(uname -m)" in
    x86_64|amd64) ;;
    *) die "现在只有 x86_64 的包，这台是 $(uname -m)；可以从源码装：https://github.com/$REPO" ;;
  esac
  [ $# -le 2 ] || die '参数过多（bash get.sh --help 看用法）'
  has sha256sum || die '需要 sha256sum 来校验安装包'

  mkdir -p "$BASE" "$BIN" || die "建不了 $BASE"
  local tmp
  tmp=$(mktemp -d "$BASE/.get-XXXXXXXX") || die '建不了临时目录'
  # shellcheck disable=SC2064  # 现在就展开：退出时 main 早返回了，局部变量已经没了
  trap "rm -rf -- $(printf %q "$tmp")" EXIT

  local image="$tmp/Feiyu.AppImage"
  if [ -n "${1:-}" ]; then
    [ -f "$1" ] || die "找不到文件：$1"
    local digest=${2:-}
    digest=${digest#sha256:}
    digest=${digest,,}
    [[ $digest =~ ^[0-9a-f]{64}$ ]] || die '离线安装需要官方 SHA256 校验值作为第二个参数'
    cp -- "$1" "$image" || die "读不了 $1"
    verify_sha256 "$image" "$digest" || die '安装包 SHA256 校验失败'
  else
    has curl || has wget || die '需要 curl 或 wget'
    download_latest "$image"
  fi
  chmod +x "$image"

  say '解开安装包'
  (cd "$tmp" && ./Feiyu.AppImage --appimage-extract >/dev/null 2>&1 </dev/null) \
    || die '解不开这个 AppImage，文件可能没下完整，重跑一遍试试'
  local root="$tmp/squashfs-root"
  { [ -x "$root/AppRun" ] && [ -x "$root/resources/backend/feiyu-backend" ]; } \
    || die '包里缺东西，这不像是 Biscuit / Feiyu 的 AppImage'

  local version
  if ! version=$("$root/resources/backend/feiyu-backend" --version 2>&1 </dev/null); then
    printf '%s\n' "$version" >&2
    die '自带的程序在这台机器上起不来。系统太旧的话（要 glibc 2.35 以上，也就是 Ubuntu 22.04 那一代）请从源码装；原来装的没动'
  fi
  version=${version#feiyu }
  [[ $version =~ ^[0-9][0-9A-Za-z.+-]*$ ]] || die "认不出版本号：$version"

  local missing
  missing=$(ldd "$root/feiyu-desktop" 2>/dev/null | awk '/not found/ {print $1}' | sort -u | tr '\n' ' ') || true

  local app="$BASE/app-$version"
  if [ -e "$app" ]; then
    mv -- "$app" "$tmp/old"
  fi
  mv -- "$root" "$app"
  touch -- "$app"

  write_shim "$BIN/feiyu-desktop" "$app/AppRun"
  local cli=''
  if [ ! -e "$BIN/feiyu" ] || grep -qF -- "$MARK" "$BIN/feiyu" 2>/dev/null; then
    write_shim "$BIN/feiyu" "$app/resources/backend/feiyu-backend"
    cli=yes
  else
    warn "$BIN/feiyu 是别的方式装的（比如源码版），没有覆盖；这一版的终端程序在 $app/resources/backend/feiyu-backend"
  fi

  local apps="$DATA/applications" icons="$DATA/icons/hicolor/256x256/apps"
  mkdir -p "$apps" "$icons"
  cp -f -- "$app/usr/share/icons/hicolor/256x256/apps/feiyu-desktop.png" "$icons/feiyu.png" 2>/dev/null \
    || warn '包里没找到图标，菜单里会是默认图标'
  local wmclass entry="$BIN/feiyu-desktop"
  wmclass=$(sed -n 's/^StartupWMClass=//p' "$app/feiyu.desktop" 2>/dev/null | head -n1) || true
  # 桌面文件的 Exec 有自己的转义规则，跟 shell 的不一样
  entry=${entry//\\/\\\\}; entry=${entry//\"/\\\"}; entry=${entry//\$/\\\$}; entry=${entry//\`/\\\`}; entry=${entry//%/%%}
  cat > "$apps/feiyu.desktop" <<DESKTOP_ENTRY
[Desktop Entry]
Type=Application
Name=Biscuit
Comment=AI coding workbench
Exec="$entry" %F
Icon=feiyu
Terminal=false
Categories=Development;
StartupWMClass=${wmclass:-feiyu}
DESKTOP_ENTRY
  if has update-desktop-database; then
    update-desktop-database "$apps" >/dev/null 2>&1 || true
  fi
  if [ -f "$DATA/icons/hicolor/icon-theme.cache" ] && has gtk-update-icon-cache; then
    gtk-update-icon-cache -q -t -f "$DATA/icons/hicolor" >/dev/null 2>&1 || true
  fi

  # 留下这一版和上一版：正开着的窗口可能还在用上一版的文件
  find "$BASE" -mindepth 1 -maxdepth 1 -type d -name 'app-*' -printf '%T@\t%p\n' \
    | sort -rn | tail -n +3 | cut -f2- \
    | while IFS= read -r old; do rm -rf -- "$old"; done

  local onpath='' rc=''
  case ":$PATH:" in
    *":$BIN:"*) onpath=yes ;;
    *) rc=$(add_to_path) || rc='' ;;
  esac
  say "装好了 Biscuit $version"
  say '桌面版：应用菜单里的 Biscuit，或者运行 feiyu-desktop'
  if [ -n "$cli" ]; then
    if [ -n "$onpath" ]; then
      say '终端版：运行 feiyu'
    elif [ -n "$rc" ]; then
      say "终端版：新开一个终端窗口运行 feiyu（这个窗口里要先运行 source ${rc/#"$HOME"/\~}）"
    else
      say "终端版：运行 $BIN/feiyu"
      warn "$BIN 不在 PATH 里；想直接敲 feiyu 的话，把 export PATH=\"\$HOME/.local/bin:\$PATH\" 加进 shell 配置"
    fi
  fi
  if [ -n "$rc" ]; then
    say "已经往 ${rc/#"$HOME"/\~} 加了一行，好让终端找得到 ~/.local/bin 里的命令"
  fi
  say '打开 Biscuit 后选择项目文件夹。需要发送任务时，点「连接模型」配置服务。'
  if [ -n "$missing" ]; then
    warn "桌面版还缺这些系统库：$missing（装上才开得了窗口，终端版不受影响）"
  fi
}

# 整个脚本都在上面的函数里，到这一行才开始做事：curl | bash 是边下边执行的，
# 下到一半断了的话 bash 读不到这一行，什么都不会发生。
main "$@"
