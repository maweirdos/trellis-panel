(module
  (import "crux" "memory" (memory 1 1))
  (data (i32.const 9216) "[crux] ")
  (func (export "format") (param $title i32) (param $body i32) (result i32 i32)
    (if (i32.le_u (local.get $title) (i32.const 193))
      (then
        (memory.copy (i32.const 7) (i32.const 0) (local.get $title))
        (memory.copy (i32.const 0) (i32.const 9216) (i32.const 7))
        (local.set $title (i32.add (local.get $title) (i32.const 7)))))
    (local.get $title)
    (local.get $body)))
