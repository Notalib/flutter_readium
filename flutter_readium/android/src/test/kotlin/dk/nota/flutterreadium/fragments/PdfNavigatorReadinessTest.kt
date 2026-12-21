package dk.nota.flutterreadium.fragments

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PdfNavigatorReadinessTest {
    private val readiness = PdfNavigatorReadiness()

    @Test
    fun disposedBeforeWait() =
        runBlocking {
            readiness.dispose()
            assertFalse(withTimeout(1000) { readiness.awaitStart() })
        }

    @Test
    fun disposedDuringWait() =
        runBlocking {
            val result = async(start = CoroutineStart.UNDISPATCHED) { readiness.awaitStart() }
            assertFalse(result.isCompleted)
            readiness.dispose()
            assertFalse(withTimeout(1000) { result.await() })
        }

    @Test
    fun pauseAllowsRestartButDisposalIsFinal() =
        runBlocking {
            readiness.setStarted(true)
            readiness.setStarted(false)
            val result = async(start = CoroutineStart.UNDISPATCHED) { readiness.awaitStart() }
            assertFalse(result.isCompleted)
            readiness.setStarted(true)
            assertTrue(withTimeout(1000) { result.await() })
            readiness.dispose()
            readiness.setStarted(true)
            assertFalse(withTimeout(1000) { readiness.awaitStart() })
        }
}
