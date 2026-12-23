#!/bin/sh
# Run from a trusted checkout or pipe the official script into sh.
set -eu
umask 077
fail() { printf 'CloudDive: %s\n' "$*" >&2; exit 1; }
usage() { printf '%s\n' 'Usage: sh install.sh [--mirror cnb|github] [--dir PATH] [--dry-run]'; }

install_clouddive() {
    mirror=${CLOUDDIVE_MIRROR:-cnb}
    dir=${CLOUDDIVE_INSTALL_DIR:-"$HOME/.local/share/clouddive"}
    dry=no
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --mirror) [ "$#" -ge 2 ] || fail 'missing mirror'; mirror=$2; shift 2 ;;
            --dir) [ "$#" -ge 2 ] && [ -n "$2" ] || fail 'missing directory'; dir=$2; shift 2 ;;
            --dry-run) dry=yes; shift ;;
            --help|-h) usage; return ;;
            *) usage >&2; fail "unexpected argument: $1" ;;
        esac
    done
    case "$mirror" in
        cnb) url=https://cnb.cool/yuwen-gueen/clouddive ;;
        github) url=https://github.com/yuwenGueen/clouddive ;;
        *) fail 'use --mirror cnb or --mirror github' ;;
    esac
    case "$dir" in /*) ;; *) dir="$PWD/$dir" ;; esac
    bin="$HOME/.local/bin"
    skill="$HOME/.agents/skills/clouddive"
    if [ -f cli/clouddive ] && [ -f skills/clouddive/SKILL.md ]; then
        dir=$(pwd -P)
        echo "Reuse $dir"
    elif [ -e "$dir/.git" ]; then
        echo "Update $dir from $url (fast-forward only)"
        if [ "$dry" = no ]; then
            origin=$(git -C "$dir" remote get-url origin)
            [ "${origin%.git}" = "$url" ] || fail 'unexpected origin, choose another --dir or match --mirror'
            [ "$(git -C "$dir" branch --show-current)" = main ] || fail 'expected main branch'
            [ -z "$(git -C "$dir" status --porcelain)" ] || fail 'local changes found, skipping update'
            git -C "$dir" pull --ff-only origin main
        fi
    else
        echo "Clone $url into $dir"
        if [ "$dry" = no ]; then
            mkdir -p "$(dirname "$dir")"
            git clone --depth 1 --branch main "$url" "$dir"
        fi
    fi
    echo "Link $dir/cli/clouddive -> $bin/clouddive"
    echo "Install Skill $skill/SKILL.md"
    if [ "$dry" = no ]; then
        command -v python3 >/dev/null || fail 'install Python 3 first'
        [ -x "$dir/cli/clouddive" ] && [ -f "$dir/skills/clouddive/SKILL.md" ] || fail 'incomplete checkout'
        mkdir -p "$bin" "$skill"
        if [ -L "$bin/clouddive" ]; then
            [ "$(readlink "$bin/clouddive")" = "$dir/cli/clouddive" ] || ln -sfn "$dir/cli/clouddive" "$bin/clouddive"
        else
            [ ! -e "$bin/clouddive" ] || fail "refusing to overwrite $bin/clouddive"
            ln -s "$dir/cli/clouddive" "$bin/clouddive"
        fi
        if ! cmp -s "$dir/skills/clouddive/SKILL.md" "$skill/SKILL.md"; then
            [ ! -L "$skill/SKILL.md" ] && [ ! -d "$skill/SKILL.md" ] || fail 'unexpected Skill target'
            tmp=$(mktemp "$skill/.install.XXXXXX")
            trap 'rm -f "$tmp"' EXIT
            cp "$dir/skills/clouddive/SKILL.md" "$tmp"
            if [ -f "$skill/SKILL.md" ]; then
                cp "$skill/SKILL.md" "$(mktemp "$skill/SKILL.md.bak.XXXXXX")"
            fi
            mv "$tmp" "$skill/SKILL.md"
            trap - EXIT
        fi
    fi
    case ":$PATH:" in *":$bin:"*) ;; *) echo 'Add to your shell profile and run now: export PATH="$HOME/.local/bin:$PATH"' ;; esac
    echo 'Preview clients with clouddive setup --dry-run, then run clouddive setup and clouddive init.'
}

install_clouddive "$@"
