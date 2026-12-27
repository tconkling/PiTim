package dev.pi.jetbrainsdiff

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.util.SystemInfo
import com.intellij.ui.AppIcon
import java.awt.Taskbar
import java.lang.reflect.Method
import javax.swing.JFrame

private val LOG = logger<PendingBadge>()

/**
 * The app icon badge counting diffs in windows the user has not been to since they opened: on the macOS dock icon
 * (one badge for the app), on each project's taskbar entry elsewhere.
 *
 * `AppIcon.setErrorBadge` does nothing while any IDE window is active, which is exactly when a diff lands in another
 * window, so this calls the per-platform `_setTextBadge` behind it.
 */
object PendingBadge {
    // EDT only. Frames we put a badge on, so we clear only our own.
    private val badged = HashSet<JFrame>()
    private var dockBadged = false

    fun update() {
        val app = ApplicationManager.getApplication()
        if (!app.isDispatchThread) {
            app.invokeLater({ update() }, ModalityState.any())
            return
        }
        val counts = ProjectManager.getInstance().openProjects
            .filter { !it.isDisposed }
            .mapNotNull { project ->
                val server = project.getServiceIfCreated(PiIdeServer::class.java) ?: return@mapNotNull null
                val frame = server.reviews.frame ?: return@mapNotNull null
                frame to server.reviews.unseenCount
            }
        if (SystemInfo.isMac) {
            val total = counts.sumOf { it.second }
            if (total > 0 || dockBadged) {
                setDockBadge(if (total > 0) total.toString() else null)
                dockBadged = total > 0
            }
        } else {
            val stillOpen = counts.map { it.first }.toSet()
            badged.retainAll(stillOpen)
            for ((frame, count) in counts) {
                if (count > 0) {
                    setFrameBadge(frame, count.toString())
                    badged.add(frame)
                } else if (badged.remove(frame)) {
                    setFrameBadge(frame, null)
                }
            }
        }
    }

    private fun setDockBadge(text: String?) {
        try {
            if (Taskbar.isTaskbarSupported() && Taskbar.getTaskbar().isSupported(Taskbar.Feature.ICON_BADGE_TEXT)) {
                Taskbar.getTaskbar().setIconBadge(text)
            }
        } catch (e: Exception) {
            LOG.debug("pi diff review: cannot set dock badge", e)
        }
    }

    private val textBadgeMethod: Method? by lazy {
        var type: Class<*>? = AppIcon.getInstance().javaClass
        while (type != null) {
            try {
                return@lazy type.getDeclaredMethod("_setTextBadge", JFrame::class.java, String::class.java)
                    .apply { isAccessible = true }
            } catch (_: NoSuchMethodException) {
                type = type.superclass
            }
        }
        null
    }

    private fun setFrameBadge(frame: JFrame, text: String?) {
        try {
            textBadgeMethod?.invoke(AppIcon.getInstance(), frame, text)
        } catch (e: Exception) {
            LOG.debug("pi diff review: cannot set taskbar badge", e)
        }
    }
}
