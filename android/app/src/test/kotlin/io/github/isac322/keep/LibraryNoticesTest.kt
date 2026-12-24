package io.github.isac322.keep

import io.github.isac322.keep.ui.libraryNotices
import org.junit.Assert.assertEquals
import org.junit.Test

class LibraryNoticesTest {
    @Test
    fun listsEachUsedLicenseWithItsLibrariesAndText() {
        val export = """{
            "libraries": [
                {"uniqueId": "a:one", "artifactVersion": "1.0", "licenses": ["Apache-2.0"]},
                {"uniqueId": "b:two", "artifactVersion": "2.0", "licenses": ["Apache-2.0", "LGPL-2.1-or-later"]}
            ],
            "licenses": {
                "Apache-2.0": {"name": "Apache License 2.0", "content": "Full text"},
                "LGPL-2.1-or-later": {"name": "Alternative without text"}
            }
        }"""
        assertEquals("Apache License 2.0\n\n- a:one 1.0\n- b:two 2.0\n\nFull text", libraryNotices(export))
    }
}
