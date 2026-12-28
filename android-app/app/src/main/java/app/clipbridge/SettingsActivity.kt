package app.clipbridge

import android.app.AlertDialog
import android.app.StatusBarManager
import android.appwidget.AppWidgetManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputFilter
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

class SettingsActivity : ComponentActivity() {
    private val prefs get() = app.prefs
    private val repo get() = app.repo

    override fun onCreate(savedInstanceState: Bundle?) {
        Ui.edgeToEdge(this)
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_settings)
        Ui.padForSystemBars(findViewById(R.id.settingsRoot))
        findViewById<TextView>(R.id.versionText).text = "ClipBridge ${BuildConfig.VERSION_NAME}"
        findViewById<LinearLayout>(R.id.rowDeviceName).setOnClickListener { editDeviceName() }
        Ui.constrainWidth(this, findViewById<LinearLayout>(R.id.column), 560)
        findViewById<ImageButton>(R.id.btnBack).setOnClickListener { finish() }

        findViewById<LinearLayout>(R.id.rowChangePass).setOnClickListener {
            startActivity(Intent(this, SetupActivity::class.java).putExtra(SetupActivity.EXTRA_CHANGE, true))
        }

        val receive = findViewById<Switch>(R.id.rowReceiveSwitch)
        receive.isChecked = prefs.syncEnabled
        receive.setOnCheckedChangeListener { _, on ->
            prefs.syncEnabled = on
            if (on) SyncService.start(this) else SyncService.stop(this)
            SendWidget.refresh(this)
        }
        findViewById<LinearLayout>(R.id.rowReceive).setOnClickListener { receive.toggle() }

        val gallery = findViewById<Switch>(R.id.rowGallerySwitch)
        gallery.isChecked = prefs.saveToGallery
        gallery.setOnCheckedChangeListener { _, on -> prefs.saveToGallery = on }
        findViewById<LinearLayout>(R.id.rowGallery).setOnClickListener { gallery.toggle() }
        findViewById<LinearLayout>(R.id.rowWidget).setOnClickListener { addWidget() }

        findViewById<LinearLayout>(R.id.rowBattery).setOnClickListener {
            runCatching {
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            }
        }
        findViewById<LinearLayout>(R.id.rowTile).setOnClickListener { addTile() }
        findViewById<LinearLayout>(R.id.rowSyncSpeed).setOnClickListener { pickSyncSpeed() }
        findViewById<LinearLayout>(R.id.rowDebugLog).setOnClickListener {
            val log = DebugLog.dump(prefs)
            val cm = getSystemService(ClipboardManager::class.java)
            cm.setPrimaryClip(ClipData.newPlainText("ClipBridge debug log", log))
            Toast.makeText(this, "Debug log copied", Toast.LENGTH_SHORT).show()
        }

        findViewById<LinearLayout>(R.id.rowDeleteAll).setOnClickListener {
            confirm("Delete all clips?", "They're removed from your Google Drive for every device. This can't be undone.", "Delete all") {
                lifecycleScope.launch {
                    val msg = try { repo.deleteAllClips(); "All clips deleted" } catch (e: Exception) { "Couldn't delete: ${e.message}" }
                    Toast.makeText(this@SettingsActivity, msg, Toast.LENGTH_SHORT).show()
                }
            }
        }
        findViewById<LinearLayout>(R.id.rowSignOut).setOnClickListener {
            confirm("Sign out?", "This phone stops syncing and forgets its passphrase. Your other devices aren't affected.", "Sign out") {
                SyncService.stop(this)
                Auth.forget()
                repo.forgetLocalCopies()
                repo.vault.clear()
                prefs.clearAccount()
                SendWidget.refresh(this)
                startActivity(Intent(this, SetupActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
                finish()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        findViewById<TextView>(R.id.rowKeyValue).text = repo.vault.keyCheck ?: "Not set"
        findViewById<TextView>(R.id.rowEmailTitle).text = prefs.email ?: ""
        findViewById<TextView>(R.id.rowSyncSpeedSub).text = prefs.syncMode.label
        findViewById<TextView>(R.id.rowDeviceNameSub).text = prefs.deviceLabel
        val allowed = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        findViewById<TextView>(R.id.rowBatterySub).text =
            if (allowed) "Allowed. Clips keep arriving" else "Not allowed yet. Tap to allow"
    }

    /** How this phone shows up on your other devices. Travels encrypted, inside each clip. */
    private fun editDeviceName() {
        val pad = Ui.dp(this, 22)
        val input = EditText(this).apply {
            setText(prefs.deviceName)
            hint = prefs.defaultDeviceLabel
            setSingleLine()
            filters = arrayOf(InputFilter.LengthFilter(Names.MAX_DEVICE_NAME))
            setSelection(text.length)
        }
        val box = FrameLayout(this).apply { setPadding(pad, Ui.dp(this@SettingsActivity, 8), pad, 0); addView(input) }
        AlertDialog.Builder(this).setTitle("Device name")
            .setMessage("Your other devices show it next to everything sent from this phone. Leave it empty to use the model name.")
            .setView(box)
            .setPositiveButton("Save") { _, _ ->
                prefs.deviceName = input.text.toString()
                findViewById<TextView>(R.id.rowDeviceNameSub).text = prefs.deviceLabel
                DebugLog.add("Device name changed")
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun pickSyncSpeed() {
        val modes = SyncMode.values()
        val labels = modes.map { "${it.label}\n${it.hint}" }.toTypedArray()
        val current = modes.indexOf(prefs.syncMode)
        AlertDialog.Builder(this).setTitle("Sync speed")
            .setSingleChoiceItems(labels, current) { dialog, which ->
                prefs.syncMode = modes[which]
                findViewById<TextView>(R.id.rowSyncSpeedSub).text = modes[which].label
                dialog.dismiss()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun addWidget() {
        val manager = getSystemService(AppWidgetManager::class.java)
        if (manager.isRequestPinAppWidgetSupported) {
            manager.requestPinAppWidget(ComponentName(this, SendWidget::class.java), null, null)
        } else {
            Toast.makeText(this, "Long-press your home screen, choose Widgets, then ClipBridge.", Toast.LENGTH_LONG).show()
        }
    }

    private fun addTile() {
        if (Build.VERSION.SDK_INT >= 33) {
            getSystemService(StatusBarManager::class.java).requestAddTileService(
                ComponentName(this, SendTileService::class.java), getString(R.string.tile_label),
                Icon.createWithResource(this, R.drawable.ic_notif), mainExecutor
            ) { }
        } else {
            Toast.makeText(this, "Swipe down twice, tap the pencil, and drag in Send clipboard.", Toast.LENGTH_LONG).show()
        }
    }

    private fun confirm(title: String, message: String, action: String, onYes: () -> Unit) {
        AlertDialog.Builder(this).setTitle(title).setMessage(message)
            .setPositiveButton(action) { _, _ -> onYes() }
            .setNegativeButton("Cancel", null)
            .show()
    }
}
