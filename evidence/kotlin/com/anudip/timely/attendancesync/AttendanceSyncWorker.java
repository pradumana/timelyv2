package com.anudip.timely.attendancesync;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.work.ForegroundInfo;
import androidx.work.ListenableWorker;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.facebook.react.ReactApplication;
import com.facebook.react.ReactHost;
import com.facebook.react.ReactInstanceEventListener;
import com.facebook.react.ReactInstanceManager;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.ReactContext;
import com.facebook.react.bridge.UiThreadUtil;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.internal.featureflags.ReactNativeNewArchitectureFeatureFlags;
import com.facebook.react.jstasks.HeadlessJsTaskConfig;
import com.facebook.react.jstasks.HeadlessJsTaskContext;
import com.google.android.gms.common.internal.ServiceSpecificExtraArgs;
import expo.modules.notifications.service.NotificationsService;
import java.util.concurrent.TimeUnit;
import kotlin.Metadata;
import kotlin.jvm.internal.Intrinsics;
import kotlin.jvm.internal.Ref;

/* JADX INFO: compiled from: AttendanceSyncWorker.kt */
/* JADX INFO: loaded from: classes3.dex */
@Metadata(m1012d1 = {"\u0000:\n\u0002\u0018\u0002\n\u0002\u0018\u0002\n\u0000\n\u0002\u0018\u0002\n\u0000\n\u0002\u0018\u0002\n\u0002\b\u0003\n\u0002\u0018\u0002\n\u0000\n\u0002\u0018\u0002\n\u0000\n\u0002\u0010\u0002\n\u0000\n\u0002\u0010\u000e\n\u0002\b\u0002\n\u0002\u0018\u0002\n\u0002\b\u0002\u0018\u0000 \u00132\u00020\u0001:\u0001\u0013B\u0017\u0012\u0006\u0010\u0002\u001a\u00020\u0003\u0012\u0006\u0010\u0004\u001a\u00020\u0005¢\u0006\u0004\b\u0006\u0010\u0007J\b\u0010\b\u001a\u00020\tH\u0016J\b\u0010\n\u001a\u00020\u000bH\u0016J\u0010\u0010\f\u001a\u00020\r2\u0006\u0010\u000e\u001a\u00020\u000fH\u0002J\u0018\u0010\u0010\u001a\u00020\r2\u0006\u0010\u0011\u001a\u00020\u00122\u0006\u0010\u000e\u001a\u00020\u000fH\u0002¨\u0006\u0014"}, m1013d2 = {"Lcom/anudip/timely/attendancesync/AttendanceSyncWorker;", "Landroidx/work/Worker;", "appContext", "Landroid/content/Context;", "workerParams", "Landroidx/work/WorkerParameters;", "<init>", "(Landroid/content/Context;Landroidx/work/WorkerParameters;)V", "getForegroundInfo", "Landroidx/work/ForegroundInfo;", "doWork", "Landroidx/work/ListenableWorker$Result;", "startReactNativeSync", "", "workId", "", "startHeadlessTask", "reactContext", "Lcom/facebook/react/bridge/ReactContext;", "Companion", "attendance-sync-work_release"}, m1014k = 1, m1015mv = {2, 1, 0}, m1017xi = 48)
public final class AttendanceSyncWorker extends Worker {
    public static final String HEADLESS_TASK_NAME = "TimelyAttendanceImmediateSync";
    private static final long HEADLESS_TASK_TIMEOUT_MS = 240000;
    private static final String NOTIFICATION_CHANNEL_ID = "attendance-sync-v2";
    private static final int NOTIFICATION_ID = 7405;
    private static final long WORK_TIMEOUT_MINUTES = 5;

    /* JADX WARN: 'super' call moved to the top of the method (can break code semantics) */
    public AttendanceSyncWorker(Context appContext, WorkerParameters workerParams) {
        super(appContext, workerParams);
        Intrinsics.checkNotNullParameter(appContext, "appContext");
        Intrinsics.checkNotNullParameter(workerParams, "workerParams");
    }

    @Override // androidx.work.Worker
    public ForegroundInfo getForegroundInfo() {
        if (Build.VERSION.SDK_INT >= 26) {
            Object systemService = getApplicationContext().getSystemService(NotificationsService.NOTIFICATION_KEY);
            Intrinsics.checkNotNull(systemService, "null cannot be cast to non-null type android.app.NotificationManager");
            ((NotificationManager) systemService).createNotificationChannel(new NotificationChannel(NOTIFICATION_CHANNEL_ID, "Attendance sync", 4));
        }
        Notification notificationBuild = new NotificationCompat.Builder(getApplicationContext(), NOTIFICATION_CHANNEL_ID).setSmallIcon(android.R.drawable.stat_notify_sync).setContentTitle("Attendance sync in progress").setContentText("Offline attendance is being synced.").setCategory("progress").setPriority(1).setOnlyAlertOnce(true).setOngoing(true).build();
        Intrinsics.checkNotNullExpressionValue(notificationBuild, "build(...)");
        return new ForegroundInfo(NOTIFICATION_ID, notificationBuild);
    }

    @Override // androidx.work.Worker
    public ListenableWorker.Result doWork() {
        ListenableWorker.Result resultRetry;
        String string = getId().toString();
        Intrinsics.checkNotNullExpressionValue(string, "toString(...)");
        AttendanceSyncWorkCoordinator.Completion completionRegister = AttendanceSyncWorkCoordinator.INSTANCE.register(string);
        try {
            try {
                startReactNativeSync(string);
                resultRetry = (completionRegister.getLatch().await(5L, TimeUnit.MINUTES) && completionRegister.getSuccessful()) ? ListenableWorker.Result.success() : ListenableWorker.Result.retry();
                Intrinsics.checkNotNull(resultRetry);
            } catch (Exception unused) {
                resultRetry = ListenableWorker.Result.retry();
                Intrinsics.checkNotNull(resultRetry);
            }
            return resultRetry;
        } finally {
            AttendanceSyncWorkCoordinator.INSTANCE.remove(string);
        }
    }

    private final void startReactNativeSync(final String workId) {
        Object applicationContext = getApplicationContext();
        final ReactApplication reactApplication = applicationContext instanceof ReactApplication ? (ReactApplication) applicationContext : null;
        if (reactApplication == null) {
            throw new IllegalStateException("Application does not implement ReactApplication");
        }
        UiThreadUtil.runOnUiThread(new Runnable() { // from class: com.anudip.timely.attendancesync.AttendanceSyncWorker$$ExternalSyntheticLambda0
            @Override // java.lang.Runnable
            public final void run() {
                AttendanceSyncWorker.startReactNativeSync$lambda$1(reactApplication, this, workId);
            }
        });
    }

    /* JADX INFO: Access modifiers changed from: private */
    /* JADX WARN: Type inference failed for: r3v0, types: [T, com.anudip.timely.attendancesync.AttendanceSyncWorker$startReactNativeSync$1$2] */
    /* JADX WARN: Type inference failed for: r3v1, types: [T, com.anudip.timely.attendancesync.AttendanceSyncWorker$startReactNativeSync$1$1] */
    public static final void startReactNativeSync$lambda$1(ReactApplication reactApplication, final AttendanceSyncWorker attendanceSyncWorker, final String str) {
        ReactInstanceEventListener reactInstanceEventListener = null;
        if (ReactNativeNewArchitectureFeatureFlags.enableBridgelessArchitecture()) {
            final ReactHost reactHost = reactApplication.getReactHost();
            if (reactHost == null) {
                throw new IllegalStateException("ReactHost is not available".toString());
            }
            ReactContext currentReactContext = reactHost.getCurrentReactContext();
            if (currentReactContext != null) {
                attendanceSyncWorker.startHeadlessTask(currentReactContext, str);
                return;
            }
            final Ref.ObjectRef objectRef = new Ref.ObjectRef();
            objectRef.element = new ReactInstanceEventListener() { // from class: com.anudip.timely.attendancesync.AttendanceSyncWorker$startReactNativeSync$1$1
                @Override // com.facebook.react.ReactInstanceEventListener
                public void onReactContextInitialized(ReactContext context) {
                    ReactInstanceEventListener reactInstanceEventListener2;
                    Intrinsics.checkNotNullParameter(context, "context");
                    ReactHost reactHost2 = reactHost;
                    if (objectRef.element == null) {
                        Intrinsics.throwUninitializedPropertyAccessException(ServiceSpecificExtraArgs.CastExtraArgs.LISTENER);
                        reactInstanceEventListener2 = null;
                    } else {
                        reactInstanceEventListener2 = objectRef.element;
                    }
                    reactHost2.removeReactInstanceEventListener(reactInstanceEventListener2);
                    attendanceSyncWorker.startHeadlessTask(context, str);
                }
            };
            if (objectRef.element == 0) {
                Intrinsics.throwUninitializedPropertyAccessException(ServiceSpecificExtraArgs.CastExtraArgs.LISTENER);
            } else {
                reactInstanceEventListener = (ReactInstanceEventListener) objectRef.element;
            }
            reactHost.addReactInstanceEventListener(reactInstanceEventListener);
            reactHost.start();
            return;
        }
        final ReactInstanceManager reactInstanceManager = reactApplication.getReactNativeHost().getReactInstanceManager();
        Intrinsics.checkNotNullExpressionValue(reactInstanceManager, "getReactInstanceManager(...)");
        ReactContext currentReactContext2 = reactInstanceManager.getCurrentReactContext();
        if (currentReactContext2 != null) {
            attendanceSyncWorker.startHeadlessTask(currentReactContext2, str);
            return;
        }
        final Ref.ObjectRef objectRef2 = new Ref.ObjectRef();
        objectRef2.element = new ReactInstanceEventListener() { // from class: com.anudip.timely.attendancesync.AttendanceSyncWorker$startReactNativeSync$1$2
            @Override // com.facebook.react.ReactInstanceEventListener
            public void onReactContextInitialized(ReactContext context) {
                ReactInstanceEventListener reactInstanceEventListener2;
                Intrinsics.checkNotNullParameter(context, "context");
                ReactInstanceManager reactInstanceManager2 = reactInstanceManager;
                if (objectRef2.element == null) {
                    Intrinsics.throwUninitializedPropertyAccessException(ServiceSpecificExtraArgs.CastExtraArgs.LISTENER);
                    reactInstanceEventListener2 = null;
                } else {
                    reactInstanceEventListener2 = objectRef2.element;
                }
                reactInstanceManager2.removeReactInstanceEventListener(reactInstanceEventListener2);
                attendanceSyncWorker.startHeadlessTask(context, str);
            }
        };
        if (objectRef2.element == 0) {
            Intrinsics.throwUninitializedPropertyAccessException(ServiceSpecificExtraArgs.CastExtraArgs.LISTENER);
        } else {
            reactInstanceEventListener = (ReactInstanceEventListener) objectRef2.element;
        }
        reactInstanceManager.addReactInstanceEventListener(reactInstanceEventListener);
        reactInstanceManager.createReactContextInBackground();
    }

    /* JADX INFO: Access modifiers changed from: private */
    public final void startHeadlessTask(ReactContext reactContext, String workId) {
        WritableMap writableMapCreateMap = Arguments.createMap();
        writableMapCreateMap.putString("source", "work-manager");
        writableMapCreateMap.putString("workId", workId);
        Intrinsics.checkNotNullExpressionValue(writableMapCreateMap, "apply(...)");
        HeadlessJsTaskContext.INSTANCE.getInstance(reactContext).startTask(new HeadlessJsTaskConfig(HEADLESS_TASK_NAME, writableMapCreateMap, HEADLESS_TASK_TIMEOUT_MS, true, null, 16, null));
    }
}
