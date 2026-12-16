package com.anudip.timely.attendancesync;

import io.sentry.protocol.Request;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import kotlin.Metadata;
import kotlin.jvm.internal.DefaultConstructorMarker;
import kotlin.jvm.internal.Intrinsics;

/* JADX INFO: compiled from: AttendanceSyncWorkCoordinator.kt */
/* JADX INFO: loaded from: classes3.dex */
@Metadata(m1012d1 = {"\u0000*\n\u0002\u0018\u0002\n\u0002\u0010\u0000\n\u0002\b\u0003\n\u0002\u0018\u0002\n\u0002\u0010\u000e\n\u0002\u0018\u0002\n\u0002\b\u0003\n\u0002\u0010\u0002\n\u0000\n\u0002\u0010\u000b\n\u0002\b\u0003\bÆ\u0002\u0018\u00002\u00020\u0001:\u0001\u000fB\t\b\u0002¢\u0006\u0004\b\u0002\u0010\u0003J\u000e\u0010\b\u001a\u00020\u00072\u0006\u0010\t\u001a\u00020\u0006J\u0016\u0010\n\u001a\u00020\u000b2\u0006\u0010\t\u001a\u00020\u00062\u0006\u0010\f\u001a\u00020\rJ\u000e\u0010\u000e\u001a\u00020\u000b2\u0006\u0010\t\u001a\u00020\u0006R\u001a\u0010\u0004\u001a\u000e\u0012\u0004\u0012\u00020\u0006\u0012\u0004\u0012\u00020\u00070\u0005X\u0082\u0004¢\u0006\u0002\n\u0000¨\u0006\u0010"}, m1013d2 = {"Lcom/anudip/timely/attendancesync/AttendanceSyncWorkCoordinator;", "", "<init>", "()V", "completions", "Ljava/util/concurrent/ConcurrentHashMap;", "", "Lcom/anudip/timely/attendancesync/AttendanceSyncWorkCoordinator$Completion;", "register", "workId", "complete", "", "successful", "", "remove", "Completion", "attendance-sync-work_release"}, m1014k = 1, m1015mv = {2, 1, 0}, m1017xi = 48)
public final class AttendanceSyncWorkCoordinator {
    public static final AttendanceSyncWorkCoordinator INSTANCE = new AttendanceSyncWorkCoordinator();
    private static final ConcurrentHashMap<String, Completion> completions = new ConcurrentHashMap<>();

    /* JADX INFO: compiled from: AttendanceSyncWorkCoordinator.kt */
    @Metadata(m1012d1 = {"\u0000$\n\u0002\u0018\u0002\n\u0002\u0010\u0000\n\u0000\n\u0002\u0018\u0002\n\u0000\n\u0002\u0010\u000b\n\u0002\b\u000e\n\u0002\u0010\b\n\u0000\n\u0002\u0010\u000e\n\u0000\b\u0086\b\u0018\u00002\u00020\u0001B\u001b\u0012\b\b\u0002\u0010\u0002\u001a\u00020\u0003\u0012\b\b\u0002\u0010\u0004\u001a\u00020\u0005¢\u0006\u0004\b\u0006\u0010\u0007J\t\u0010\u000e\u001a\u00020\u0003HÆ\u0003J\t\u0010\u000f\u001a\u00020\u0005HÆ\u0003J\u001d\u0010\u0010\u001a\u00020\u00002\b\b\u0002\u0010\u0002\u001a\u00020\u00032\b\b\u0002\u0010\u0004\u001a\u00020\u0005HÆ\u0001J\u0013\u0010\u0011\u001a\u00020\u00052\b\u0010\u0012\u001a\u0004\u0018\u00010\u0001HÖ\u0003J\t\u0010\u0013\u001a\u00020\u0014HÖ\u0001J\t\u0010\u0015\u001a\u00020\u0016HÖ\u0001R\u0011\u0010\u0002\u001a\u00020\u0003¢\u0006\b\n\u0000\u001a\u0004\b\b\u0010\tR\u001a\u0010\u0004\u001a\u00020\u0005X\u0086\u000e¢\u0006\u000e\n\u0000\u001a\u0004\b\n\u0010\u000b\"\u0004\b\f\u0010\r¨\u0006\u0017"}, m1013d2 = {"Lcom/anudip/timely/attendancesync/AttendanceSyncWorkCoordinator$Completion;", "", "latch", "Ljava/util/concurrent/CountDownLatch;", "successful", "", "<init>", "(Ljava/util/concurrent/CountDownLatch;Z)V", "getLatch", "()Ljava/util/concurrent/CountDownLatch;", "getSuccessful", "()Z", "setSuccessful", "(Z)V", "component1", "component2", "copy", "equals", Request.JsonKeys.OTHER, "hashCode", "", "toString", "", "attendance-sync-work_release"}, m1014k = 1, m1015mv = {2, 1, 0}, m1017xi = 48)
    public static final /* data */ class Completion {
        private final CountDownLatch latch;
        private volatile boolean successful;

        /* JADX WARN: Multi-variable type inference failed */
        public Completion() {
            this(null, false, 3, 0 == true ? 1 : 0);
        }

        public static /* synthetic */ Completion copy$default(Completion completion, CountDownLatch countDownLatch, boolean z, int i, Object obj) {
            if ((i & 1) != 0) {
                countDownLatch = completion.latch;
            }
            if ((i & 2) != 0) {
                z = completion.successful;
            }
            return completion.copy(countDownLatch, z);
        }

        /* JADX INFO: renamed from: component1, reason: from getter */
        public final CountDownLatch getLatch() {
            return this.latch;
        }

        /* JADX INFO: renamed from: component2, reason: from getter */
        public final boolean getSuccessful() {
            return this.successful;
        }

        public final Completion copy(CountDownLatch latch, boolean successful) {
            Intrinsics.checkNotNullParameter(latch, "latch");
            return new Completion(latch, successful);
        }

        public boolean equals(Object other) {
            if (this == other) {
                return true;
            }
            if (!(other instanceof Completion)) {
                return false;
            }
            Completion completion = (Completion) other;
            return Intrinsics.areEqual(this.latch, completion.latch) && this.successful == completion.successful;
        }

        public int hashCode() {
            return (this.latch.hashCode() * 31) + Boolean.hashCode(this.successful);
        }

        public String toString() {
            return "Completion(latch=" + this.latch + ", successful=" + this.successful + ")";
        }

        public Completion(CountDownLatch latch, boolean z) {
            Intrinsics.checkNotNullParameter(latch, "latch");
            this.latch = latch;
            this.successful = z;
        }

        public /* synthetic */ Completion(CountDownLatch countDownLatch, boolean z, int i, DefaultConstructorMarker defaultConstructorMarker) {
            this((i & 1) != 0 ? new CountDownLatch(1) : countDownLatch, (i & 2) != 0 ? false : z);
        }

        public final CountDownLatch getLatch() {
            return this.latch;
        }

        public final boolean getSuccessful() {
            return this.successful;
        }

        public final void setSuccessful(boolean z) {
            this.successful = z;
        }
    }

    private AttendanceSyncWorkCoordinator() {
    }

    /* JADX WARN: Multi-variable type inference failed */
    public final Completion register(String workId) {
        Intrinsics.checkNotNullParameter(workId, "workId");
        Completion completion = new Completion(null, false, 3, 0 == true ? 1 : 0);
        completions.put(workId, completion);
        return completion;
    }

    public final void complete(String workId, boolean successful) {
        Intrinsics.checkNotNullParameter(workId, "workId");
        Completion completion = completions.get(workId);
        if (completion != null) {
            completion.setSuccessful(successful);
            completion.getLatch().countDown();
        }
    }

    public final void remove(String workId) {
        Intrinsics.checkNotNullParameter(workId, "workId");
        completions.remove(workId);
    }
}
