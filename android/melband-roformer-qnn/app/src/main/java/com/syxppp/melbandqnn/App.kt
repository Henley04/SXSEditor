package com.syxppp.melbandqnn

import android.app.Application
import com.syxppp.melbandqnn.pipeline.PipelineState
import com.syxppp.melbandqnn.util.Logx

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        instance = this
        Settings.init(this)
        Logx.init(this)
        PipelineState.init()
    }

    companion object {
        lateinit var instance: App
            private set
    }
}
