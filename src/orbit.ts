// Trusted Blender program. User choices are data in params.json.
export const ORBIT = String.raw`# Original procedural 3D scene for Blender 5.3. No external files.
import bpy, math, random, json
from pathlib import Path

bpy.ops.wm.read_factory_settings(use_empty=True)
s=bpy.context.scene
out=Path(__file__).resolve().parent
params=json.loads((out/'params.json').read_text())
s.render.engine='CYCLES'
s.cycles.device='CPU'
s.cycles.samples=4
s.cycles.use_denoising=False
s.cycles.max_bounces=0
s.render.resolution_x,s.render.resolution_y=640,360
s.render.resolution_percentage=100
s.render.fps=20
s.frame_start,s.frame_end=1,20*params['seconds']
s.render.threads_mode='FIXED'
s.render.threads=2
s.view_settings.view_transform='Standard'
s.render.image_settings.media_type='VIDEO'
s.render.image_settings.file_format='FFMPEG'
s.render.ffmpeg.format='MPEG4'
s.render.ffmpeg.codec='H264'
s.render.ffmpeg.constant_rate_factor='HIGH'
s.render.ffmpeg.ffmpeg_preset='REALTIME'
s.render.ffmpeg.audio_codec='NONE'
s.render.filepath=str(out/'orbit.mp4')
s.world=bpy.data.worlds.new('Night')
if s.world.node_tree is None:s.world.use_nodes=True
s.world.node_tree.nodes.get('Background').inputs[0].default_value=(0.003,0.006,0.021,1)
s.world.node_tree.nodes.get('Background').inputs[1].default_value=1
bpy.ops.object.camera_add(location=(0,-15,5.8))
cam=s.camera=bpy.context.object
cam.rotation_euler=(-cam.location).to_track_quat('-Z','Y').to_euler()
cam.data.type='ORTHO'
cam.data.ortho_scale=9
def color(h):
    return tuple((int(h[i:i+2],16)/255)**2.2 for i in (0,2,4))+(1.0,)
def mat(name,fill=None):
    m=bpy.data.materials.new(name)
    t=m.node_tree
    t.nodes.clear()
    outnode=t.nodes.new('ShaderNodeOutputMaterial')
    em=t.nodes.new('ShaderNodeEmission')
    t.links.new(em.outputs[0],outnode.inputs[0])
    if fill: em.inputs[0].default_value=color(fill)
    return m,t,em

def ramp(t,socket,pairs):
    node=t.nodes.new('ShaderNodeValToRGB')
    t.links.new(socket,node.inputs[0])
    r=node.color_ramp
    r.elements.remove(r.elements[1])
    for i,(pos,c) in enumerate(pairs):
        e=r.elements.new(pos) if i else r.elements[0]
        e.position=pos
        e.color=color(c)
    r.interpolation='EASE'
    return node.outputs[0]

def planet(name,pal,marble=False):
    m,t,em=mat(name)
    def node(kind):
        return t.nodes.new('ShaderNode'+kind)
    def op(mode,a,b=0):
        n=node('Math')
        n.operation=mode
        for i,x in enumerate([a,b]):
            if isinstance(x,(float,int)):n.inputs[i].default_value=x
            else:t.links.new(x,n.inputs[i])
        return n.outputs[0]
    d=node('VectorMath')
    d.operation='DOT_PRODUCT'
    t.links.new(node('NewGeometry').outputs['Normal'],d.inputs[0])
    d.inputs[1].default_value=(-0.79,-0.20,0.58)
    light=op('ADD',op('MULTIPLY',d.outputs['Value'],0.48),0.5)
    if marble:
        co=node('TexCoord').outputs['Generated']
        noise=node('TexNoise')
        noise.inputs['Scale'].default_value=4.2
        noise.inputs['Detail'].default_value=3.1
        noise.inputs['Distortion'].default_value=0.7
        t.links.new(co,noise.inputs['Vector'])
        sep=node('SeparateXYZ')
        t.links.new(co,sep.inputs[0])
        z=op('ADD',sep.outputs['Z'],op('MULTIPLY',noise.outputs[0],0.144))
        stripe=op('SINE',op('MULTIPLY',z,65))
        light=op('ADD',light,op('MULTIPLY',stripe,0.043))
    c=ramp(t,light,pal)
    rim=node('LayerWeight').outputs['Facing']
    mix=node('MixRGB')
    mix.blend_type='ADD'
    t.links.new(op('POWER',rim,4.5),mix.inputs[0])
    t.links.new(c,mix.inputs[1])
    mix.inputs[2].default_value=color('77d7ec')
    t.links.new(mix.outputs[0],em.inputs[0])
    return m

def ball(radius,m):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=96,ring_count=48,radius=radius)
    obj=bpy.context.object
    obj.data.materials.append(m)
    for p in obj.data.polygons:p.use_smooth=True
    return obj

def mesh(name,verts,faces,m):
    data=bpy.data.meshes.new(name)
    data.from_pydata(verts,[],faces)
    data.materials.append(m)
    ob=bpy.data.objects.new(name,data)
    s.collection.objects.link(ob)
    return ob

def anchor(name,parent=None):
    ob=bpy.data.objects.new(name,None)
    s.collection.objects.link(ob)
    ob.parent=parent
    return ob

tilt=anchor('Ecliptic')
tilt.rotation_euler[1]=-0.3
palettes={
 'blue':['141633','1c2451','244583','1778ac','37d0d2','dbfff0'],
 'red':['29142c','621636','a21d2e','e63d27','ff8141','fff2af'],
 'green':['0f1928','0b373c','146655','19a975','65dfa0','fbffb5'],
 'purple':['17112e','331854','62207b','a243c4','e789df','ffe3f5']}
ice=planet('Ice giant',list(zip([0,.27,.45,.64,.86,1],palettes[params['color']])),True)
gold=planet('Warm moon',[(0,'802641'),(.31,'cd4541'),(.65,'ff943e'),(1,'fff7aa')])
ivory=planet('Pearl',[(0,'47376f'),(.55,'df9d9d'),(1,'fffadc')])
giant=ball(1.39,ice)
giant.parent=tilt
giant.driver_add('rotation_euler',2).driver.expression='(frame-1)*0.017'
def ring(a,b,c):
    verts,faces=[],[]
    for i in range(256):
        theta=i*math.tau/256
        verts.extend((r*math.cos(theta),r*math.sin(theta),0) for r in (a,b))
        j=i*2
        faces.append((j,j+1,(j+3)%512,(j+2)%512))
    ob=mesh('Orbit',verts,faces,mat('Band',c)[0])
    ob.parent=tilt
for band in [(1.77,1.8,'f69357'),(1.86,2.04,'ffba65'),(2.07,2.1,'fff0a7'),
             (2.14,2.34,'e37858'),(2.35,2.39,'ac4c64'),(2.45,2.47,'ffad75'),
             (2.61,2.626,'77628d'),(3.12,3.139,'446f91')]:
    ring(*band)
for index in range(params['moons']):
    radius,dist,material=[(.28,3.13,gold),(.13,3.13,ivory),(.09,2.62,ivory),(.17,3.64,gold),(.11,3.64,ivory),(.08,2.62,gold)][index]
    phase=.1+index*math.tau/params['moons']
    a=anchor('Orbit pivot',tilt)
    a.driver_add('rotation_euler',2).driver.expression=str(phase)+'+(frame-1)*'+str(math.tau/60*(3.13/dist)**1.5)
    sat=ball(radius,material)
    sat.parent=a
    sat.location.x=dist
rng=random.Random(43)
for tint,num in [('4c78a5',160),('94dcd6',38),('ffdf9b',18)]:
    verts,faces=[],[]
    for i in range(num):
        x,z=rng.uniform(-5,5),rng.uniform(-5,1.25)
        size=rng.uniform(.006,.022)*(1 if num>40 else 1.7)
        at=len(verts)
        for q in range(8):
            d=size*(1.7 if q%2==0 else .44)
            verts.append((x+d*math.cos(q*math.pi/4),5,z+d*math.sin(q*math.pi/4)))
        faces.append(tuple(range(at,at+8)))
    mesh('Stars',verts,faces,mat('Starlight',tint)[0])
bpy.ops.render.render(animation=True)
`;
