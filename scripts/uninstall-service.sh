#!/bin/sh
# Stop the Tandem launchd agent and remove it. Sprites are untouched.
LABEL=com.tandem.server
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "stopped $LABEL" || echo "$LABEL was not running"
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
