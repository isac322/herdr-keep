# JNA (used by the UniFFI bindings) reflects over these.
-keep class com.sun.jna.** { *; }
-keepclassmembers class * extends com.sun.jna.** { public *; }
-dontwarn java.awt.**
# UniFFI generated bindings and callback interfaces.
-keep class io.github.isac322.keep.core.** { *; }
