package com.cjber.kiln

import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SharedFilesTest {
    private fun withServer(test: (MockWebServer) -> Unit) {
        val server = MockWebServer()
        server.start()
        try {
            test(server)
        } finally {
            server.close()
        }
    }

    @Test
    fun webImagesCarryNoAuthorization() = withServer { server ->
        server.enqueue(MockResponse().setBody("png"))
        val bytes = readWeb(OkHttpClient(), server.url("/a.png").toString())
        assertEquals("png", bytes.decodeToString())
        assertNull(server.takeRequest().getHeader("Authorization"))
    }

    @Test
    fun webImagesPastTheCapAreRefused() = withServer { server ->
        server.enqueue(MockResponse().setBody("x".repeat(10 * 1024 * 1024 + 1)))
        val failure = runCatching { readWeb(OkHttpClient(), server.url("/big.png").toString()) }
        assertTrue(failure.isFailure)
    }
}
