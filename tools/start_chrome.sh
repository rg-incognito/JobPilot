#!/usr/bin/env bash
# Chrome with background throttling/discarding of tabs turned off, so an unattended Naukri hunt runs at full speed.
# Only takes effect if Chrome is not already running (close it first, or let autostart launch it at login).
exec google-chrome \
  --disable-background-timer-throttling \
  --disable-renderer-backgrounding \
  --disable-backgrounding-occluded-windows \
  --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling \
  "$@"
