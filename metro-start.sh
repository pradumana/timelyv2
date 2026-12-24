#!/usr/bin/env zsh
# metro-start.sh — start Metro + forward adb port in one command
# Usage: ./metro-start.sh
# Or add to .zshrc: alias timely='cd ~/kiroProjects/timelyv2.0 && ./metro-start.sh'

export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
export JAVA_HOME="/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home"

LOGFILE="$HOME/Library/Logs/timely-metro.log"
PIDFILE="/tmp/timely-metro.pid"

# Kill any existing Metro
if [ -f "$PIDFILE" ]; then
  OLD_PID=$(cat "$PIDFILE")
  kill "$OLD_PID" 2>/dev/null && echo "Stopped old Metro (pid $OLD_PID)"
  rm -f "$PIDFILE"
fi
pkill -f "expo start" 2>/dev/null

# Forward adb port
echo "Forwarding adb port..."
adb reverse tcp:8081 tcp:8081 2>/dev/null && echo "✓ adb port forwarded" || echo "⚠ adb not connected yet — run 'adb reverse tcp:8081 tcp:8081' after emulator starts"

# Start Metro detached — survives terminal close
echo "Starting Metro bundler..."
nohup sh -c "cd /Users/pradyumansharma/kiroProjects/timelyv2.0/app && npx expo start --port 8081" \
  > "$LOGFILE" 2>&1 &
echo $! > "$PIDFILE"
echo "✓ Metro started (pid $(cat $PIDFILE))"
echo "  Logs: tail -f $LOGFILE"

# Wait for Metro to be ready, then relaunch app
echo "Waiting for Metro to be ready..."
for i in $(seq 1 30); do
  sleep 1
  if curl -s http://localhost:8081/status | grep -q "packager-status:running" 2>/dev/null; then
    echo "✓ Metro ready"
    break
  fi
  printf "."
done
echo ""

# Restart app on emulator
if adb devices 2>/dev/null | grep -q "emulator"; then
  echo "Restarting app on emulator..."
  adb shell am force-stop org.anudip.timely.v2 2>/dev/null
  sleep 1
  adb reverse tcp:8081 tcp:8081
  adb shell am start -n org.anudip.timely.v2/.MainActivity
  echo "✓ App relaunched"
else
  echo "No emulator detected — start the emulator then run:"
  echo "  adb reverse tcp:8081 tcp:8081"
  echo "  adb shell am force-stop org.anudip.timely.v2 && adb shell am start -n org.anudip.timely.v2/.MainActivity"
fi
