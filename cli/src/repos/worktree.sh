# Keep the raw status stream on the host. A clean filter can run an arbitrary
# program; disabling it can also produce a false dirty result. Flag uncertainty.
worktree() (
    keys=$(git config --name-only --get-regexp '^filter[.].*[.](clean|process)$') || [ "$?" = 1 ] || exit 1
    set --
    set -f
    IFS=$nl
    for key in $keys; do
        case $key in
            *'='*) exit 1 ;;
            filter.*.clean|filter.*.process) set -- "$@" -c "$key=" -c "${key%.*}.required=false" ;;
            *) exit 1 ;;
        esac
    done
    if [ -n "$keys" ]; then
        { git ls-files | git check-attr --stdin filter || echo unknown; } | awk '!/: filter: (unspecified|unset)$/ { found=1 } END { if (found) print "filters" }'
    fi
    { git ls-files --stage || echo unknown; } | awk '/^160000 |^unknown$/ { print "submodules"; exit }'
    set -- -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"
    if command -v timeout >/dev/null; then set -- timeout -k 1 5 git "$@"; else set -- git "$@"; fi
    case $mode in
        inspect|diff|files) set -- "$@" -c core.quotePath=true status --no-renames --untracked-files=all ;;
        *) set -- "$@" status --untracked-files=normal ;;
    esac
    "$@" --porcelain=v2 --branch --ahead-behind --ignore-submodules=dirty
)
