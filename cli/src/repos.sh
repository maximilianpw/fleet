# Visit explicit checkouts first, then divide the remaining budget fairly.
# Emit the path before Git runs so a deadline can identify the stalled row.
inspect() {
    if [ ! -L "$1/.git" ] && { [ -d "$1/.git" ] || [ -f "$1/.git" ]; }; then
        line "path $1"
        snapshot "$1" </dev/null
    elif [ "$mode" != scan ]; then
        line "path $1"
        echo not_checkout
    fi
}

verify_origin() (
    # Don't inherit checkout/global rewrites, helpers, proxies, SSH commands,
    # forwarded agents or an interactive prompt. No redirects or host enrollment.
    cd / || exit 1
    env -i PATH="$PATH" HOME=/dev/null GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https:ssh GIT_SSH_VARIANT=ssh GIT_SSH_COMMAND='ssh -F /dev/null -o BatchMode=yes -o ForwardAgent=no -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ConnectTimeout=8' git -c credential.helper= -c http.followRedirects=false ls-remote -- "$url" HEAD >/dev/null
)

snapshot() (
    export GIT_CEILING_DIRECTORIES="${1%/*}" GIT_WORK_TREE="$1"
    cd "$1" || { echo inaccessible; exit; }
    git rev-parse --git-dir >/dev/null || { echo invalid_or_untrusted; exit; }
    read_origin
    verification=not_checked
    if [ "$mode" = verify ]; then
        case $origin in
            absent|unsupported) verification=skipped ;;
            *) if verify_origin; then verification=reachable; else verification=failed; fi ;;
        esac
    fi
    cache=$(git rev-parse --verify --quiet '@{upstream}^{commit}') || cache=-
    # An explicit exit marker distinguishes a failed Git from a clean tree.
    { worktree; echo "exit $?"; } | awk -v origin="$origin" -v verify="$verification" -v cache="$cache" '
        BEGIN { ref = ahead = behind = "-"; reason = "ok" }
        /^submodules$/ { if (reason == "ok") reason = "submodules" }
        /^filters$/ { reason = "filters" }
        /^# branch.oid / { oid = $3 }
        /^# branch.head / { branch = $3 }
        /^# branch.upstream / { ref = $3 }
        /^# branch.ab / { ahead = $3; behind = $4 }
        /^[12u] / { dirty = 1 }
        /^[?] / { untracked = 1 }
        /^exit / {
            if ($2 == 124 || $2 == 137) print "timeout"
            else if ($2 == 129) print "unsupported_git"
            else if ($2 != 0 || !length(oid) || !length(branch)) print "status_failed"
            else print branch, oid, dirty+0, untracked+0, reason, ref, cache, ahead, behind, origin, verify
        }'
)

echo fleet-repos
for path do
    expand_root "$path" || exit 1
    if usable_root "$root"; then inspect "$root"; else line "unavailable $root"; fi
done
if [ "$mode" = scan ]; then
    budget=$(((limit - $#) / $#))
    for path do
        expand_root "$path" || exit 1
        usable_root "$root" || continue
        { find "$root" -mindepth 1 -maxdepth 1 -type d ! -name .git ! -name "*$nl*" -print || line "unavailable $root"; } | {
            count=0
            while IFS= read -r dir; do
                case $dir in 'unavailable '*) line "$dir"; break ;; esac
                if [ "$count" -ge "$budget" ]; then line "truncated $root"; break; fi
                count=$((count + 1))
                inspect "$dir"
            done
        }
    done
fi
echo end
