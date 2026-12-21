use crate::score_batch;
use jni::{
    objects::{JObject, JString},
    sys::jdoubleArray,
    JNIEnv,
};

#[no_mangle]
pub extern "system" fn Java_expo_modules_pantoufasearch_PantoufaSearchModule_scoreNative(
    mut env: JNIEnv,
    _this: JObject,
    query: JString,
    titles: JString,
) -> jdoubleArray {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> jni::errors::Result<_> {
            let query: String = env.get_string(&query)?.into();
            let titles: String = env.get_string(&titles)?.into();
            let scores = score_batch(&query, &titles);
            let array = env.new_double_array(scores.len() as i32)?;
            env.set_double_array_region(&array, 0, &scores)?;
            Ok(array.into_raw())
        },
    ));
    result
        .ok()
        .and_then(Result::ok)
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_expo_modules_pantoufasearch_PantoufaSearchModule_extractNative(
    mut env: JNIEnv,
    _this: JObject,
    kind: JString,
    html: JString,
) -> jni::sys::jstring {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let kind: String = env.get_string(&kind).ok()?.into();
        let html: String = env.get_string(&html).ok()?.into();
        let result = match kind.as_str() {
            "recommendations" | "pairs" => crate::ranking::compute(&kind, &html),
            _ => crate::html::extract(&kind, &html),
        }?;
        Some(env.new_string(result).ok()?.into_raw())
    }))
    .ok()
    .flatten()
    .unwrap_or(std::ptr::null_mut())
}
