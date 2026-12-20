package io.github.isac322.keep

import io.github.isac322.keep.ui.parentFolder
import io.github.isac322.keep.ui.sameProjectFolder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectFolderTest {
    @Test
    fun parentNavigationDoesNotLeaveFilesystemRoot() {
        assertEquals("/", parentFolder("/repo/"))
        assertNull(parentFolder("/"))
        assertEquals("D:\\", parentFolder("D:\\repo\\"))
        assertNull(parentFolder("D:\\"))
        assertEquals("\\\\server\\share", parentFolder("\\\\server\\share\\repo"))
        assertNull(parentFolder("\\\\server\\share\\"))
    }

    @Test
    fun projectionSelectsExactDirectoryWithoutMergingUnrelatedProjects() {
        assertTrue(sameProjectFolder("/home/user/my project", "/home/user/my project/"))
        assertFalse(sameProjectFolder("/home/user/Repo", "/home/user/repo"))
        assertTrue(sameProjectFolder("D:\\Projects\\My Repo\\", "d:/projects/my repo"))
        assertFalse(sameProjectFolder("/home/user/repo", "/home/user/another/repo"))
        assertFalse(sameProjectFolder("/home/user/repo", "/home/user/repo/subfolder"))
    }
}
