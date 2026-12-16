import assert from "node:assert/strict"
import {restore, place, size} from "../web/layout.js"

const cards = Array.from({length: 18}, (_, i) => ({
  key: "public/" + i, hints: {width: (i % 4) + 2, mobileWidth: i % 2 + 1}
}))
assert.deepEqual(size({hints:{minWidth:99,width:2.1}},12),{width:6,minimum:2})
assert.equal(size({full:true,hints:{width:3}},12).width,12)
assert.equal(size({hints:{mobileWidth:1,mobileMinWidth:2}},2).width,2)
assert.equal(size({hints:{minWidth:5,width:3}},12).width,5)
const pair = cards.slice(0,2).map(c=>({...c,hints:{width:6}}))
const [a,b] = restore(pair,12)
assert.deepEqual(place([a,b], {...a,x:6},12), [{...b,x:0},{...a,x:6}])
assert.deepEqual(restore(pair,12,[null,{}, {...a,x:-1}, {...b,h:1e9}]), [a,b])
assert.deepEqual(restore(pair,12,[a,a,{...b,x:0}]), [a,b])
assert.equal(restore([cards[2],pair[0]],12,[{...a,h:400},b])[0].h,400)
const whole = {...a, key:"full", w:12}
const lower = [a,b].map(p=>({...p,row:1}))
assert.deepEqual(place([whole,...lower],{...whole,row:1},12),[a,b,{...whole,row:1}])
for (const cols of [2,12]) {
  let layout = restore(cards,cols)
  for (let i=0; i<500; i++) {
    const item = layout[i%layout.length]
    const w = 1+i%cols
    const next = {...item,w:Math.max(cols===2?1:2,w),row:i%(layout.at(-1).row+2)}
    next.x = (i*7)%(cols-next.w+1)
    layout = place(layout,next,cols)
    const occupied = new Set()
    for (const {x,row,w} of layout) {
      assert(x>=0 && x+w<=cols)
      for (let col=x;col<x+w;col++) {
        assert(!occupied.has(row*cols+col))
        occupied.add(row*cols+col)
      }
    }
    assert.deepEqual(restore(cards,cols,layout),layout)
  }
}
