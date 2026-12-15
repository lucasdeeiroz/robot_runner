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

# Keep CameraX & ML Kit
-keep class androidx.camera.** { *; }
-dontwarn androidx.camera.**
