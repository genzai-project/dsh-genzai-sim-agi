package ai.genzai.mobile

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

/**
 * 系统锁封装：只问系统「通过没通过」，不接触、不保存生物数据。
 * 优先 BiometricPrompt（强生物识别 + 设备凭据）；系统没有生物识别就退到锁屏密码。
 */
object AppLock {
    /** 允许的组合：强生物识别或设备凭据；不含弱生物识别。 */
    val AUTHENTICATORS: Int =
        BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL

    fun canUseBiometric(context: Context): Boolean = try {
        val manager = BiometricManager.from(context)
        // API 30+：强生物识别或设备凭据都算；老系统组合可能不被支持，再看单独的强生物识别。
        manager.canAuthenticate(AUTHENTICATORS) == BiometricManager.BIOMETRIC_SUCCESS ||
            manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS
    } catch (_: Exception) {
        false
    }

    fun hasDeviceCredential(context: Context): Boolean = try {
        context.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == true
    } catch (_: Exception) {
        false
    }

    fun prompt(
        activity: FragmentActivity,
        title: String,
        subtitle: String,
        onResult: (ok: Boolean, message: String?) -> Unit,
    ) {
        val callback = object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                onResult(true, null)
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                onResult(false, errString.toString())
            }

            override fun onAuthenticationFailed() {
                // 指纹没对上：系统会让用户重试，不结束流程。
            }
        }
        val prompt = BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), callback)
        // API 30+ 才把 DEVICE_CREDENTIAL 交给系统；28/29 及以下的设备凭据由 Keyguard 兜底按钮处理，
        // 避免老 ROM 在组合认证上直接抛错（华为/小米老机型常见）。
        val authenticators = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            AUTHENTICATORS
        } else {
            BiometricManager.Authenticators.BIOMETRIC_STRONG
        }
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setSubtitle(subtitle)
            .setAllowedAuthenticators(authenticators)
            .setConfirmationRequired(false)
            .build()
        try {
            prompt.authenticate(info)
        } catch (error: Exception) {
            onResult(false, error.message ?: "系统验证启动失败")
        }
    }

    fun deviceCredentialIntent(activity: Activity, title: String): Intent? = try {
        val manager = activity.getSystemService(KeyguardManager::class.java)
        if (manager?.isDeviceSecure == true) {
            manager.createConfirmDeviceCredentialIntent(title, "通过系统锁验证后继续")
        } else {
            null
        }
    } catch (_: Exception) {
        null
    }
}
