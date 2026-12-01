# 安卓宿主的 JNI 小桥：设环境变量、把输出接到日志文件，再调 nodejs-mobile 的 node::Start。
# The Android host's small JNI bridge: set the environment, send output to the log file, then call nodejs-mobile's
# node::Start.
cmake_minimum_required(VERSION 3.22.1)
project(hostbridge CXX)

add_library(node SHARED IMPORTED)
set_target_properties(node PROPERTIES IMPORTED_LOCATION ${NODE_LIBS}/${ANDROID_ABI}/libnode.so)

add_library(hostbridge SHARED hostbridge.cpp)
target_include_directories(hostbridge PRIVATE ${NODE_DIR}/include/node)
target_link_libraries(hostbridge node log)
