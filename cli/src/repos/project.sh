# Second pass: only selected checkouts. Do not send file names until the
# identity and HEAD still match. No patches, subjects, diff drivers or fetch.
changes() {
    { worktree; echo "exit $?"; } | awk -v mode="$mode" '
        /^(filters|submodules)$/ { uncertain=1 }
        /^[1u?] / {
            if (uncertain) next
            if ($1 == "?") { code="??"; untracked++; n=1 }
            else if ($1 == "u") { code=$2; conflicts++; n=10 }
            else {
                code=$2; n=8
                staged += substr(code,1,1) != "."
                unstaged += substr(code,2,1) != "."
            }
            if (mode == "files") {
                for (i=0; i<n; i++) sub(/^[^ ]* /, "")
                bytes += length($0)
                if (++count <= 128 && bytes <= 32768) print "file " code " " $0
                else truncated=1
            }
            next
        }
        /^exit / {
            if ($2 != 0 || uncertain) print "unknown"
            else print "counts", staged+0, unstaged+0, conflicts+0, untracked+0, truncated+0
        }'
}

history() {
    for flag in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_START sequencer; do
        marker=$(git rev-parse --git-path "$flag") || return 1
        if [ -e "$marker" ]; then line "operation $flag"; fi
    done
    if git show-ref --verify --quiet refs/stash; then
        { git reflog show --format=%H refs/stash && echo done; } | awk '/^done$/ { print "stashes", NR-1 }'
    elif [ "$?" = 1 ]; then echo 'stashes 0'; fi
    { git for-each-ref --count=65 --format='branch %(refname:strip=2) %(objectname) %(upstream) %(upstream:track,nobracket)' refs/heads && echo history; } | awk '
        /^branch / { bytes += length($0); if (NR > 64 || bytes > 32768) { print "branches_truncated"; next } }
        { print }'
}

project() (
    export GIT_CEILING_DIRECTORIES="${1%/*}" GIT_WORK_TREE="$1"
    usable_root "$1" && [ ! -L "$1/.git" ] && [ -e "$1/.git" ] && cd "$1" || exit 1
    read_origin
    [ "$origin" = "$2" ] || exit 1
    head=$(git rev-parse --verify HEAD) || head=-
    [ "$head" = "$3" ] || exit 1
    changes
    if [ "$mode" = inspect ]; then history; fi
)

echo fleet-project
while [ "$#" -ge 3 ]; do
    echo begin
    project "$1" "$2" "$3" </dev/null || echo changed
    echo end
    shift 3
done
if [ "$mode" = inspect ] && [ "$activity" = remote ]; then
    echo agents
    fleet agents --local --repo-activity --json 2>/dev/null || echo null
fi
exit 0
