# Keep NanoHTTPd classes and methods
-keep class org.nanohttpd.** { *; }
-dontwarn org.nanohttpd.**

# Keep Gson generic signatures and @Keep-annotated DTOs
-keepattributes Signature,InnerClasses,EnclosingMethod,RuntimeVisibleAnnotations
-keep @androidx.annotation.Keep class * { *; }
-keepclassmembers @androidx.annotation.Keep class * { *; }
-keep class com.google.gson.reflect.TypeToken { *; }
-keep class * extends com.google.gson.reflect.TypeToken
-dontwarn com.google.gson.**

# Keep CameraX & ML Kit Barcode Scanning (including barhopper JNI and component registrars)
-keep class androidx.camera.** { *; }
-dontwarn androidx.camera.**

-keep class com.google.mlkit.** { *; }
-keep interface com.google.mlkit.** { *; }
-keep class com.google.android.libraries.barhopper.** { *; }
-keep class com.google.android.gms.vision.** { *; }
-keep class com.google.android.gms.internal.mlkit_vision_barcode.** { *; }
-keep class com.google.android.gms.internal.mlkit_vision_common.** { *; }
-keep class com.google.android.gms.internal.mlkit_common.** { *; }
-keep class com.google.android.odml.** { *; }
-keep class com.google.firebase.components.** { *; }
-dontwarn com.google.mlkit.**
-dontwarn com.google.android.libraries.barhopper.**
-dontwarn com.google.android.gms.vision.**
-dontwarn com.google.android.gms.internal.mlkit_**
-dontwarn com.google.android.odml.**
-dontwarn com.google.firebase.components.**

# Prevent R8 horizontal class merging on Android lifecycle entry points and FGS/receiver lambdas
-keep,allowobfuscation class com.lucasdeeiroz.robotrunner.CompanionServerService$* { *; }
-keep,allowobfuscation class com.lucasdeeiroz.robotrunner.receiver.CompanionCommandReceiver$* { *; }
-keep,allowobfuscation class com.lucasdeeiroz.robotrunner.overlay.StopwatchOverlayService$* { *; }
-keep,allowobfuscation class com.lucasdeeiroz.robotrunner.service.CompanionAccessibilityService$* { *; }

# Gson serializes app models by reflection: renaming or stripping their fields changes the JSON
# consumed by the desktop app and the exported reports.
-keepclassmembers class !com.lucasdeeiroz.robotrunner.ui.**,com.lucasdeeiroz.robotrunner.** {
    !static !transient <fields>;
}
