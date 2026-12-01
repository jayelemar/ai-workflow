import os
import stat
import sys


def close_descriptor(descriptor):
    if descriptor is not None:
        os.close(descriptor)


def matching_directory(descriptor, device, inode):
    details = os.fstat(descriptor)
    return stat.S_ISDIR(details.st_mode) and str(details.st_dev) == device and str(details.st_ino) == inode


def open_absolute_directory(directory):
    if not os.path.isabs(directory):
        return None
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for component in directory.split(os.sep):
            if component:
                next_descriptor = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
                close_descriptor(descriptor)
                descriptor = next_descriptor
        return descriptor
    except OSError:
        close_descriptor(descriptor)
        return None


def open_child_directory(descriptor, name):
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)


def main():
    if len(sys.argv) != 16:
        return 1
    home, profile, sessions, relative_path, home_device, home_inode, profile_device, profile_inode, sessions_device, sessions_inode, device, inode, mtime_ns, size, version = sys.argv[1:]
    parts = relative_path.split(os.sep)
    if profile in ("", ".", "..") or sessions != "sessions" or version != "session-prune-v1" or not parts or any(part in ("", ".", "..") for part in parts):
        return 1
    home_descriptor = profile_descriptor = sessions_descriptor = parent_descriptor = None
    try:
        home_descriptor = open_absolute_directory(home)
        if home_descriptor is None or not matching_directory(home_descriptor, home_device, home_inode):
            return 1
        profile_descriptor = open_child_directory(home_descriptor, profile)
        if not matching_directory(profile_descriptor, profile_device, profile_inode):
            return 1
        sessions_descriptor = open_child_directory(profile_descriptor, sessions)
        if not matching_directory(sessions_descriptor, sessions_device, sessions_inode):
            return 1
        parent_descriptor = os.dup(sessions_descriptor)
        for part in parts[:-1]:
            next_descriptor = open_child_directory(parent_descriptor, part)
            close_descriptor(parent_descriptor)
            parent_descriptor = next_descriptor
        details = os.stat(parts[-1], dir_fd=parent_descriptor, follow_symlinks=False)
        if not stat.S_ISREG(details.st_mode) or str(details.st_dev) != device or str(details.st_ino) != inode or str(details.st_mtime_ns) != mtime_ns or str(details.st_size) != size:
            return 1
        os.unlink(parts[-1], dir_fd=parent_descriptor)
        return 0
    except OSError:
        return 1
    finally:
        close_descriptor(parent_descriptor)
        close_descriptor(sessions_descriptor)
        close_descriptor(profile_descriptor)
        close_descriptor(home_descriptor)


if __name__ == "__main__":
    sys.exit(main())
