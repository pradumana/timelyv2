#!/bin/zsh
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/Users/pradyumansharma/Library/Android/sdk/platform-tools:/usr/local/bin:/usr/bin:/bin"
export JAVA_HOME="/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home"
export ANDROID_HOME="/Users/pradyumansharma/Library/Android/sdk"
export HOME="/Users/pradyumansharma"
cd /Users/pradyumansharma/kiroProjects/timelyv2.0/app
# --clear on first run after a restart; subsequent KeepAlive restarts use cache
exec /opt/homebrew/bin/npx expo start --port 8081
