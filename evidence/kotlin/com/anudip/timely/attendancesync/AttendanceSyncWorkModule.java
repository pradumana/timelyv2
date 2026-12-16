package com.anudip.timely.attendancesync;

import android.content.Context;
import androidx.tracing.Trace;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingWorkPolicy;
import androidx.work.ListenableWorker;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.WorkManager;
import expo.modules.kotlin.exception.Exceptions;
import expo.modules.kotlin.functions.SyncFunctionComponent;
import expo.modules.kotlin.functions.UntypedAsyncFunctionComponent;
import expo.modules.kotlin.modules.Module;
import expo.modules.kotlin.modules.ModuleDefinitionBuilder;
import expo.modules.kotlin.modules.ModuleDefinitionData;
import expo.modules.kotlin.types.AnyType;
import expo.modules.kotlin.types.AnyTypeProvider;
import expo.modules.kotlin.types.LazyKType;
import expo.modules.kotlin.types.ReturnType;
import expo.modules.kotlin.types.ReturnTypeProvider;
import expo.modules.kotlin.types.TypeConverterProvider;
import java.util.concurrent.TimeUnit;
import kotlin.Metadata;
import kotlin.Pair;
import kotlin.Unit;
import kotlin.jvm.functions.Function0;
import kotlin.jvm.functions.Function1;
import kotlin.jvm.internal.Intrinsics;
import kotlin.jvm.internal.Reflection;
import kotlin.reflect.KType;

/* JADX INFO: compiled from: AttendanceSyncWorkModule.kt */
/* JADX INFO: loaded from: classes3.dex */
@Metadata(m1012d1 = {"\u0000\u0014\n\u0002\u0018\u0002\n\u0002\u0018\u0002\n\u0002\b\u0003\n\u0002\u0018\u0002\n\u0002\b\u0002\u0018\u0000 \u00062\u00020\u0001:\u0001\u0006B\u0007¢\u0006\u0004\b\u0002\u0010\u0003J\b\u0010\u0004\u001a\u00020\u0005H\u0016¨\u0006\u0007"}, m1013d2 = {"Lcom/anudip/timely/attendancesync/AttendanceSyncWorkModule;", "Lexpo/modules/kotlin/modules/Module;", "<init>", "()V", "definition", "Lexpo/modules/kotlin/modules/ModuleDefinitionData;", "Companion", "attendance-sync-work_release"}, m1014k = 1, m1015mv = {2, 1, 0}, m1017xi = 48)
public final class AttendanceSyncWorkModule extends Module {
    private static final String UNIQUE_WORK_NAME = "timely-immediate-attendance-sync";
    private static final String WORK_TAG = "timely-attendance-sync";

    @Override // expo.modules.kotlin.modules.Module
    public ModuleDefinitionData definition() {
        AttendanceSyncWorkModule attendanceSyncWorkModule = this;
        Trace.beginSection("[ExpoModulesCore] " + (attendanceSyncWorkModule.getClass() + ".ModuleDefinition"));
        try {
            ModuleDefinitionBuilder moduleDefinitionBuilder = new ModuleDefinitionBuilder(attendanceSyncWorkModule);
            moduleDefinitionBuilder.Name("AttendanceSyncWorkManager");
            moduleDefinitionBuilder.getAsyncFunctions().put("enqueue", new UntypedAsyncFunctionComponent("enqueue", new AnyType[0], new Function1<Object[], Object>() { // from class: com.anudip.timely.attendancesync.AttendanceSyncWorkModule$definition$lambda$2$$inlined$AsyncFunctionWithoutArgs$1
                @Override // kotlin.jvm.functions.Function1
                public final Object invoke(Object[] it) throws Exceptions.ReactContextLost {
                    Intrinsics.checkNotNullParameter(it, "it");
                    Context reactContext = this.this$0.getAppContext().getReactContext();
                    if (reactContext == null) {
                        throw new Exceptions.ReactContextLost();
                    }
                    OneTimeWorkRequest oneTimeWorkRequestBuild = new OneTimeWorkRequest.Builder((Class<? extends ListenableWorker>) AttendanceSyncWorker.class).setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30L, TimeUnit.SECONDS).addTag("timely-attendance-sync").build();
                    WorkManager.INSTANCE.getInstance(reactContext).enqueueUniqueWork("timely-immediate-attendance-sync", ExistingWorkPolicy.KEEP, oneTimeWorkRequestBuild);
                    return oneTimeWorkRequestBuild.getId().toString();
                }
            }));
            ModuleDefinitionBuilder moduleDefinitionBuilder2 = moduleDefinitionBuilder;
            TypeConverterProvider converters = moduleDefinitionBuilder2.getConverters();
            AnyType[] anyTypeArr = new AnyType[2];
            AnyType anyType = AnyTypeProvider.INSTANCE.getTypesMap().get(new Pair(Reflection.getOrCreateKotlinClass(String.class), false));
            if (anyType == null) {
                anyType = new AnyType(new LazyKType(Reflection.getOrCreateKotlinClass(String.class), false, new Function0<KType>() { // from class: com.anudip.timely.attendancesync.AttendanceSyncWorkModule$definition$lambda$2$$inlined$Function$1
                    @Override // kotlin.jvm.functions.Function0
                    public final KType invoke() {
                        return Reflection.typeOf(String.class);
                    }
                }), converters);
            }
            anyTypeArr[0] = anyType;
            AnyType anyType2 = AnyTypeProvider.INSTANCE.getTypesMap().get(new Pair(Reflection.getOrCreateKotlinClass(Boolean.class), false));
            if (anyType2 == null) {
                anyType2 = new AnyType(new LazyKType(Reflection.getOrCreateKotlinClass(Boolean.class), false, new Function0<KType>() { // from class: com.anudip.timely.attendancesync.AttendanceSyncWorkModule$definition$lambda$2$$inlined$Function$2
                    @Override // kotlin.jvm.functions.Function0
                    public final KType invoke() {
                        return Reflection.typeOf(Boolean.TYPE);
                    }
                }), converters);
            }
            anyTypeArr[1] = anyType2;
            ReturnTypeProvider returnTypeProvider = ReturnTypeProvider.INSTANCE;
            ReturnType returnType = returnTypeProvider.getTypes().get(Reflection.getOrCreateKotlinClass(Unit.class));
            if (returnType == null) {
                returnType = new ReturnType(Reflection.getOrCreateKotlinClass(Unit.class));
                returnTypeProvider.getTypes().put(Reflection.getOrCreateKotlinClass(Unit.class), returnType);
            }
            moduleDefinitionBuilder2.getSyncFunctions().put("complete", new SyncFunctionComponent("complete", anyTypeArr, returnType, new Function1<Object[], Object>() { // from class: com.anudip.timely.attendancesync.AttendanceSyncWorkModule$definition$lambda$2$$inlined$Function$3
                @Override // kotlin.jvm.functions.Function1
                public final Object invoke(Object[] objArr) {
                    Intrinsics.checkNotNullParameter(objArr, "<destruct>");
                    Object obj = objArr[0];
                    boolean zBooleanValue = ((Boolean) objArr[1]).booleanValue();
                    AttendanceSyncWorkCoordinator.INSTANCE.complete((String) obj, zBooleanValue);
                    return Unit.INSTANCE;
                }
            }));
            return moduleDefinitionBuilder.buildModule();
        } finally {
            Trace.endSection();
        }
    }
}
