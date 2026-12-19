# Used by both probes and the local-only repair. Keep scripts backslash-free
# for fish login shells. Never pass through Git stderr or print raw URLs.
exec 2>/dev/null
export LC_ALL=C GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=''
unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
command -v git >/dev/null || { echo no_git; exit 0; }
git() { command git -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }
nl='
'
line() { printf '%s' "$1$nl"; }

expand_root() {
    root=$1
    case $root in
        '~/'*)
            case $HOME in /*) ;; *) return 1 ;; esac
            root=${HOME%/}/${root#??} ;;
    esac
    case $root in *"$nl"*) return 1 ;; esac
}

usable_root() {
    part=$1
    while [ -n "$part" ]; do
        [ ! -L "$part" ] || return 1
        part=${part%/*}
    done
    [ -d "$1" ] && [ -r "$1" ] && [ -x "$1" ]
}

# Only conventional public identifiers. Reject userinfo (except SSH git@),
# helpers, ports, query strings, escapes, ambiguous or multiple URLs.
identity() {
    case $1 in
        *"$nl"*) return 1 ;;
        https://*) address=${1#https://} ;;
        ssh://git@*) address=${1#ssh://git@} ;;
        ssh://*) address=${1#ssh://} ;;
        git@*:*) address=${1#git@}; address=${address%%:*}/${address#*:} ;;
        *) return 1 ;;
    esac
    line "$address" | awk -F / '
        NF < 2 || $1 !~ /^[A-Za-z0-9][A-Za-z0-9.-]*$/ { exit 1 }
        {
            sub(/[.]git$/, "", $NF)
            id = tolower($1)
            for (i=2; i<=NF; i++) {
                did = i == 2 && length($i) == 32 && $i ~ /^did:plc:[a-z2-7]+$/
                if (!did && ($i !~ /^[a-zA-Z0-9_~.-]+$/ || $i == "." || $i == "..")) exit 1
                id = id "/" $i
            }
            print id
        }'
}

read_origin() {
    origin=unsupported
    # Preserve trailing newlines so an extra empty value cannot pass as one URL.
    raw=$(git config --get-all remote.origin.url && echo done) || {
        if [ "$?" = 1 ]; then origin=absent; fi
        return
    }
    url=${raw%"$nl"done}
    id=$(identity "$url") || return 0
    effective=$(git remote get-url --all origin && echo done) || return 0
    [ "$effective" = "$raw" ] || return 0
    origin=$id
}
